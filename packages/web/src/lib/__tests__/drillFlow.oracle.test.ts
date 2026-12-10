/**
 * 出題の解く画面の流れ（`lib/drillFlow.ts`）の oracle（TanStack Oracles。実験・枝 try/oracles）。
 *
 * 守る約束。
 * - 記録は 1 問 1 回（prd/13 §6.2）。最初に間違えた・答えを見た・解き終えた時点の判定だけを「この回」に数え、以後の判定・
 *   答えを見るは練習として送る（数えない）。
 * - 判定の結果で盤がどうなるか（prd/13 §5.2・§7.1）。判定できなければその手を盤から戻す。ただしエンジンの準備を待つときだけ
 *   盤に残し、使えない状態から使える状態へ移ったら同じ手で 1 回だけ判定し直す。盤を叩いたら残した手を捨てる（判定し直さない）。
 *   詰みの指し継ぎは応手まで進める。間違えたらその手を戻して案内を出す。解き終えたら答えた手順で解答後の表示へ。
 * - 答えを見る（prd/13 §7.1）。2 段の確認。成 / 不成の選択待ちなら 1 段目はその手の取り消し（決定・2026-12-10）。
 *   送るのは確定した手順だけ。
 *
 * 範囲外。盤そのもの（選ぶ・指す・成 / 不成・手送り）は boardShell.oracle が見る。ここでは殻を部品として使う。
 * 通信の中身（`requestAnswer` が何を返すか）は drillApi のテストが見る。ここでは結果を履歴として与える。
 */
import fc from 'fast-check';
import {
  differs,
  oracleProperty,
  pass,
  type Observation,
  type Verdict,
} from '@tanstack/oracles';
import {
  handCount,
  moveDestinations,
  parseSfen,
  pieceAt,
  positionSfen,
  type BoardState,
  type SquareRef,
} from 'shared';
import type { BrowserAnalysisPhase } from '../browserAnalysis/store';
import type { AnswerOutcome, Reveal } from '../drillApi';
import type { NavInput } from '../boardNav';
import * as study from '../study';
import * as shell from '../boardShell';
import * as flow from '../drillFlow';

// --- 起点 ---

/** 詰将棋の起点（銀の成 / 不成を選ぶ手がある） */
const START = parseSfen('4k4/P8/9/4S4/9/9/7p1/9/4K4 b NGp 1')!;
const KINDS = ['mate', 'best'] as const;
const PHASES: BrowserAnalysisPhase[] = [
  'off',
  'unsupported',
  'no-engine',
  'needs-consent',
  'idle',
  'loading',
  'analyzing',
  'error',
];
const USABLE = new Set<BrowserAnalysisPhase>(['idle', 'loading', 'analyzing']);
const VERDICTS: Reveal['verdict'][] = ['correct', 'close', 'wrong'];

const usiSq = ({ row, col }: SquareRef) =>
  `${9 - col}${String.fromCharCode(97 + row)}`;
const sqOfIndex = (n: number): SquareRef => ({
  row: Math.floor(n / 9) % 9,
  col: n % 9,
});

/** 手番側の最初に動ける駒を最初の行き先へ動かす手（テストの道具。応手・咎め筋の代わり）。無ければ null */
const firstMove = (s: BoardState): string | null => {
  for (let n = 0; n < 81; n++) {
    const q = sqOfIndex(n);
    if (pieceAt(s, q)?.side !== s.sideToMove) continue;
    const dests = moveDestinations(s, q);
    if (dests.length > 0) return `${usiSq(q)}${usiSq(dests[0])}`;
  }
  return null;
};

// --- 履歴 ---

type Op =
  | { k: 'tap'; n: number }
  | { k: 'hand'; piece: number }
  | { k: 'choose'; promote: boolean }
  | { k: 'cancel' }
  | { k: 'nav'; input: NavInput }
  /** 待っている通信の応答。判定なら r: 0 失敗 / 1 準備待ちの失敗 / 2 指し継ぎ / 3 間違い / 4 解き終えた。答えを見るなら偶数で済み・奇数で失敗 */
  | { k: 'reply'; r: number; verdict: number; wait: number }
  | { k: 'engine'; phase: number }
  /** 自明だった（除外）。失敗したら案内を出す（成功したら次の問題へ移るので、ここでは案内を消すだけ） */
  | { k: 'exclude'; ok: boolean }
  | { k: 'giveUpAsk' | 'giveUpCancel' | 'giveUp' | 'restart' | 'undoTurn' };

interface History {
  kind: number;
  ops: Op[];
}

const opArb: fc.Arbitrary<Op> = fc.oneof(
  {
    weight: 10,
    arbitrary: fc.record({ k: fc.constant('tap' as const), n: fc.nat(1000) }),
  },
  {
    weight: 2,
    arbitrary: fc.record({ k: fc.constant('hand' as const), piece: fc.nat(3) }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      k: fc.constant('choose' as const),
      promote: fc.boolean(),
    }),
  },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('cancel' as const) }) },
  {
    weight: 1,
    arbitrary: fc.record({
      k: fc.constant('exclude' as const),
      ok: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      k: fc.constant('nav' as const),
      input: fc.constantFrom<NavInput>(
        'back',
        'forward',
        'first',
        'last',
        'escape',
      ),
    }),
  },
  {
    weight: 8,
    arbitrary: fc.record({
      k: fc.constant('reply' as const),
      r: fc.nat(4),
      verdict: fc.nat(2),
      wait: fc.nat(PHASES.length - 1),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      k: fc.constant('engine' as const),
      phase: fc.nat(PHASES.length - 1),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      k: fc.constantFrom(
        'giveUpAsk' as const,
        'giveUpCancel' as const,
        'giveUp' as const,
        'restart' as const,
        'undoTurn' as const,
      ),
    }),
  },
);

const historyArb: fc.Arbitrary<History> = fc.record({
  kind: fc.nat(1),
  ops: fc.array(opArb, { maxLength: 25 }),
});

type Plan = History;
const resolve = (h: History): Plan => h;
const setupOf = (plan: Plan): flow.FlowSetup => ({
  start: START,
  kind: KINDS[plan.kind],
});

/** 盤のどこを叩くか（テストの道具。モデルと driver が同じものを使う）。選択があれば 3 回に 2 回は行き先、無ければ手番側の駒 */
const pickSquare = (s: study.StudySession, n: number): SquareRef => {
  if (n >= 900) return sqOfIndex(Math.min(80, n - 900));
  const state = study.currentState(s);
  if (s.selection !== null) {
    const dests = study.selectionDestinations(s) ?? [];
    if (dests.length > 0 && n % 3 !== 0) return dests[n % dests.length];
    return sqOfIndex(n);
  }
  const pieces: SquareRef[] = [];
  for (let i = 0; i < 81; i++)
    if (pieceAt(state, sqOfIndex(i))?.side === state.sideToMove)
      pieces.push(sqOfIndex(i));
  return pieces.length > 0 ? pieces[n % pieces.length] : sqOfIndex(n);
};

/** 判定の応答（テストの道具）。指し継ぎ・咎め筋の手は答えた後の局面から作る。応手が無ければ解き終えた扱い */
const answerOf = (
  op: Extract<Op, { k: 'reply' }>,
  after: BoardState,
): Exclude<AnswerOutcome, { kind: 'aborted' }> => {
  const reveal = (verdict: Reveal['verdict']): Reveal => ({
    verdict,
    lossCp: null,
    kifuNo: 1,
    moveNumber: 1,
    reason: 'missed_mate',
    answerMove: '5d5c+',
    answerPv: null,
    playedMove: null,
    playedLossCp: null,
    plies: 1,
    answerPlies: null,
  });
  const reply = firstMove(after);
  switch (op.r) {
    case 0:
      return { kind: 'fail', text: 'fail', waitEngineFrom: null };
    case 1:
      return { kind: 'fail', text: 'wait', waitEngineFrom: PHASES[op.wait] };
    case 2:
      return reply !== null
        ? { kind: 'continue', reply }
        : { kind: 'done', result: reveal(VERDICTS[op.verdict]) };
    case 3:
      return {
        kind: 'miss',
        reason: op.verdict % 2 === 0 ? 'not_check' : 'no_mate',
        refutation: reply !== null ? [reply] : [],
      };
    default:
      return { kind: 'done', result: reveal(VERDICTS[op.verdict]) };
  }
};
const giveUpOf = (
  op: Extract<Op, { k: 'reply' }>,
): { kind: 'done'; result: Reveal } | { kind: 'error'; text: string } =>
  op.r % 2 === 1
    ? { kind: 'error', text: 'give-up failed' }
    : {
        kind: 'done',
        result: {
          verdict: 'wrong',
          lossCp: null,
          kifuNo: 1,
          moveNumber: 1,
          reason: 'missed_mate',
          answerMove: '5d5c+',
          answerPv: null,
          playedMove: null,
          playedLossCp: null,
          plies: 1,
          answerPlies: null,
        },
      };

// --- 観測 ---

type Effect =
  | {
      k: 'answer';
      move: string;
      line: string[];
      practice: boolean;
      prepareEngine: boolean;
    }
  | { k: 'giveUp'; line: string[]; practice: boolean }
  | { k: 'record'; verdict: Reveal['verdict'] }
  | { k: 'replay' }
  /** 本物が知らない依頼を出した */
  | { k: 'unknown' };

interface View {
  line: string[];
  board: string;
  plies: number;
  choosing: boolean;
  judging: boolean;
  revealed: {
    verdict: string;
    practice: boolean;
    recorded: string | null;
    played: string[];
  } | null;
  miss: { reason: string; hasLine: boolean } | null;
  recorded: string | null;
  confirm: boolean;
  waiting: boolean;
  error: string | null;
  effects: Effect[];
}

const sfenOf = (s: study.StudySession) => positionSfen(study.currentState(s));

// --- model ---
//
// 流れを自分の言葉で持つ: 待っている通信（判定か答えを見るか）を明示し、エンジン待ちで盤に残した手も明示する
// （本物は手順の長さから導く）。盤そのものは殻（boardShell.oracle で検査済み）を部品として使う。

interface M {
  line: string[];
  board: study.StudySession;
  /** 待っている通信 */
  waitingFor: { k: 'answer'; move: string } | { k: 'giveUp' } | null;
  /** エンジン待ちで盤に残した手と、そのときのエンジンの状態 */
  kept: { move: string; from: BrowserAnalysisPhase } | null;
  revealed: View['revealed'];
  miss: View['miss'];
  recorded: Reveal['verdict'] | null;
  confirm: boolean;
  error: string | null;
}

/** 出題局面 + 手順の盤（ルールどおり。本物の `solveSession` は使わない） */
const fresh = (_plan: Plan, line: string[]) =>
  study.applyStudyMoves(START, line, 'rules');

type ModelEvent =
  | { k: 'none' }
  | { k: 'board'; ev: shell.ShellEvent }
  | { k: 'reply'; op: Extract<Op, { k: 'reply' }> }
  | { k: 'engine'; phase: BrowserAnalysisPhase }
  | { k: 'exclude'; ok: boolean }
  | { k: 'giveUpAsk' | 'giveUpCancel' | 'giveUp' | 'restart' | 'undoTurn' };

/** 画面に出ているものだけを叩く（モデルと driver が同じ見た目から決める） */
const eventOf = (
  plan: Plan,
  op: Op,
  view: {
    board: study.StudySession;
    revealed: boolean;
    judging: boolean;
    confirm: boolean;
    line: string[];
    waiting: boolean;
  },
): ModelEvent => {
  const solving = !view.revealed && !view.judging;
  switch (op.k) {
    case 'tap':
      return view.revealed
        ? { k: 'none' }
        : {
            k: 'board',
            ev: { k: 'square', square: pickSquare(view.board, op.n) },
          };
    case 'hand': {
      if (view.revealed) return { k: 'none' };
      const state = study.currentState(view.board);
      const owned = (['N', 'G', 'P'] as const).filter(
        (k) => handCount(state, state.sideToMove, k) > 0,
      );
      if (owned.length === 0)
        return {
          k: 'board',
          ev: { k: 'square', square: pickSquare(view.board, op.piece) },
        };
      return {
        k: 'board',
        ev: {
          k: 'hand',
          side: state.sideToMove,
          kind: owned[op.piece % owned.length],
        },
      };
    }
    case 'choose':
      return view.revealed || !study.isChoosingPromotion(view.board)
        ? { k: 'none' }
        : { k: 'board', ev: { k: 'choose', promote: op.promote } };
    case 'cancel':
      return view.revealed || !study.isChoosingPromotion(view.board)
        ? { k: 'none' }
        : { k: 'board', ev: { k: 'cancelChoice' } };
    case 'nav':
      return view.revealed
        ? { k: 'none' }
        : {
            k: 'board',
            ev: {
              k: 'nav',
              input: op.input,
              via: op.input === 'escape' ? 'key' : 'button',
            },
          };
    case 'reply':
      return view.judging ? { k: 'reply', op } : { k: 'none' };
    case 'engine':
      // 画面は待っている間だけエンジンの状態を流す
      return view.waiting
        ? { k: 'engine', phase: PHASES[op.phase] }
        : { k: 'none' };
    case 'giveUpAsk':
      return solving && !view.confirm ? { k: 'giveUpAsk' } : { k: 'none' };
    case 'giveUpCancel':
    case 'giveUp':
      return solving && view.confirm ? { k: op.k } : { k: 'none' };
    case 'restart':
    case 'exclude':
      // どちらも上部の行のボタン。判定中は押せない
      return view.judging ? { k: 'none' } : op;
    case 'undoTurn':
      return solving && plan.kind === 0 && view.line.length >= 2
        ? { k: 'undoTurn' }
        : { k: 'none' };
  }
};

/** 手送りの持ち主（手順の再生）。不正解の案内に咎め筋があるときだけ動ける。ここでは「動けるとき 1 回送る」とだけ見る */
const replayCan = (m: M) => m.miss?.hasLine === true && m.waitingFor === null;

const stepModel = (
  plan: Plan,
  m: M,
  ev: ModelEvent,
  tags: Set<string>,
): { m: M; effects: Effect[] } => {
  const none = { m, effects: [] as Effect[] };
  const practice = m.recorded !== null;
  /** 記録（1 問 1 回） */
  const recordOf = (verdict: Reveal['verdict']) =>
    practice
      ? { recorded: m.recorded, effects: [] as Effect[] }
      : { recorded: verdict, effects: [{ k: 'record', verdict }] as Effect[] };
  const ask = (
    base: M,
    move: string,
    board: study.StudySession,
  ): { m: M; effects: Effect[] } => {
    tags.add('answered');
    if (practice) tags.add('practice-answer');
    return {
      m: {
        ...base,
        board,
        waitingFor: { k: 'answer', move },
        kept: null,
        miss: null,
        confirm: false,
        error: null,
      },
      effects: [
        {
          k: 'answer',
          move,
          line: [...base.line, move],
          practice,
          prepareEngine: plan.kind === 0,
        },
      ],
    };
  };
  const reset = (line: string[]): M => ({
    ...m,
    line,
    board: fresh(plan, line),
    miss: null,
    error: null,
    kept: null,
    confirm: false,
  });

  switch (ev.k) {
    case 'none':
      return none;
    case 'board': {
      if (m.revealed !== null) return none;
      const b = ev.ev;
      if ((b.k === 'square' || b.k === 'hand') && m.waitingFor !== null)
        return none;
      let base = m;
      if (
        (b.k === 'square' || b.k === 'hand') &&
        m.kept !== null &&
        !study.isChoosingPromotion(m.board)
      ) {
        tags.add('kept-discarded');
        base = { ...m, board: fresh(plan, m.line), kept: null, error: null };
      }
      const step = shell.stepShell(
        shell.createShell(base.board, shell.NO_KEYS),
        b,
        { replayPv: [], baseCan: () => replayCan(m) },
        shell.SOLVE_POLICY,
      );
      let next = {
        m: { ...base, board: step.state.session },
        effects: [] as Effect[],
      };
      for (const e of step.effects) {
        if (e.k === 'submit') next = ask(next.m, e.move, e.session);
        else if (e.k === 'base') {
          tags.add('replayed');
          next = { ...next, effects: [...next.effects, { k: 'replay' }] };
        }
      }
      if (b.k === 'nav' && study.isChoosingPromotion(m.board))
        tags.add('choice-cancelled');
      return next;
    }
    case 'reply': {
      const w = m.waitingFor;
      if (w === null) return none;
      if (w.k === 'giveUp') {
        const o = giveUpOf(ev.op);
        if (o.kind === 'error') {
          tags.add('give-up-failed');
          return { m: { ...m, waitingFor: null, error: o.text }, effects: [] };
        }
        tags.add('gave-up');
        const r = recordOf('wrong');
        return {
          m: {
            ...m,
            waitingFor: null,
            recorded: r.recorded,
            board: fresh(plan, m.line),
            miss: null,
            kept: null,
            revealed: {
              verdict: 'wrong',
              practice,
              recorded: r.recorded,
              played: m.line,
            },
          },
          effects: r.effects,
        };
      }
      const o = answerOf(ev.op, study.currentState(m.board));
      switch (o.kind) {
        case 'fail':
          if (o.waitEngineFrom !== null) {
            tags.add('kept');
            return {
              m: {
                ...m,
                waitingFor: null,
                error: o.text,
                kept: { move: w.move, from: o.waitEngineFrom },
              },
              effects: [],
            };
          }
          tags.add('failed');
          return {
            m: {
              ...m,
              waitingFor: null,
              error: o.text,
              board: fresh(plan, m.line),
            },
            effects: [],
          };
        case 'continue': {
          tags.add('continued');
          const line = [...m.line, w.move, o.reply];
          return {
            m: { ...m, waitingFor: null, line, board: fresh(plan, line) },
            effects: [],
          };
        }
        case 'miss': {
          tags.add(practice ? 'missed-again' : 'missed');
          const r = recordOf('wrong');
          const hasLine = o.refutation.length > 0;
          return {
            m: {
              ...m,
              waitingFor: null,
              recorded: r.recorded,
              miss: { reason: o.reason, hasLine },
              board: fresh(plan, m.line),
            },
            effects: r.effects,
          };
        }
        case 'done': {
          tags.add(practice ? 'done-practice' : 'done');
          const r = recordOf(o.result.verdict);
          return {
            m: {
              ...m,
              waitingFor: null,
              recorded: r.recorded,
              revealed: {
                verdict: o.result.verdict,
                practice,
                recorded: r.recorded,
                played: [...m.line, w.move],
              },
            },
            effects: r.effects,
          };
        }
      }
      return none;
    }
    case 'engine': {
      const k = m.kept;
      if (k === null) return none;
      if (m.waitingFor !== null) {
        tags.add('engine-while-giving-up');
        return none;
      }
      if (USABLE.has(k.from) || !USABLE.has(ev.phase)) {
        tags.add('engine-not-ready');
        return none;
      }
      tags.add('retried');
      return ask(m, k.move, m.board);
    }
    case 'giveUpAsk':
      if (study.isChoosingPromotion(m.board)) {
        tags.add('give-up-cancels-choice');
        return {
          m: { ...m, board: study.cancelPromotion(m.board) },
          effects: [],
        };
      }
      return { m: { ...m, confirm: true }, effects: [] };
    case 'giveUpCancel':
      return { m: { ...m, confirm: false }, effects: [] };
    case 'giveUp':
      tags.add('give-up-asked');
      if (study.isChoosingPromotion(m.board)) tags.add('give-up-drops-choice');
      return {
        m: {
          ...m,
          confirm: false,
          waitingFor: { k: 'giveUp' },
          error: null,
          board: study.isChoosingPromotion(m.board)
            ? fresh(plan, m.line)
            : m.board,
        },
        effects: [{ k: 'giveUp', line: m.line, practice }],
      };
    case 'restart':
      if (m.revealed !== null) tags.add('restart-after-reveal');
      return { m: { ...reset([]), revealed: null }, effects: [] };
    case 'undoTurn':
      tags.add('undo-turn');
      return { m: reset(m.line.slice(0, -2)), effects: [] };
    case 'exclude':
      if (!ev.ok) tags.add('exclude-failed');
      return {
        m: { ...m, error: ev.ok ? null : 'exclude failed' },
        effects: [],
      };
  }
};

const viewOfModel = (m: M, effects: Effect[]): View => ({
  line: m.line,
  board: sfenOf(m.board),
  plies: m.board.steps.length,
  choosing: study.isChoosingPromotion(m.board),
  judging: m.waitingFor !== null,
  revealed: m.revealed,
  miss: m.miss,
  recorded: m.recorded,
  confirm: m.confirm,
  waiting: m.kept !== null,
  error: m.error,
  effects,
});

interface Expected {
  after: Array<{ view: View; tags: string[] }>;
}

const model = (plan: Plan): Expected => {
  let m: M = {
    line: [],
    board: fresh(plan, []),
    waitingFor: null,
    kept: null,
    revealed: null,
    miss: null,
    recorded: null,
    confirm: false,
    error: null,
  };
  const after: Expected['after'] = [];
  for (const op of plan.ops) {
    const tags = new Set<string>();
    const ev = eventOf(plan, op, {
      board: m.board,
      revealed: m.revealed !== null,
      judging: m.waitingFor !== null,
      confirm: m.confirm,
      line: m.line,
      waiting: m.kept !== null,
    });
    const step = stepModel(plan, m, ev, tags);
    m = step.m;
    after.push({ view: viewOfModel(m, step.effects), tags: [...tags] });
  }
  return { after };
};

// --- driver ---
//
// 画面（`DrillRunner`）と同じ組み立て: 操作は `stepFlow`、依頼は画面が実行して結果を `answered` / `gaveUp` で戻す、
// エンジンの状態は待っている間だけ `engine` で流す。

const effectOf = (e: flow.FlowEffect): Effect => {
  switch (e.k) {
    case 'answer':
      return {
        k: 'answer',
        move: e.move,
        line: e.line,
        practice: e.practice,
        prepareEngine: e.prepareEngine,
      };
    case 'giveUp':
      return { k: 'giveUp', line: e.line, practice: e.practice };
    case 'record':
      return { k: 'record', verdict: e.verdict };
    case 'replay':
      return { k: 'replay' };
    default:
      return { k: 'unknown' };
  }
};

const driver = (
  plan: Plan,
  observe: (checkpoint: string, value: unknown) => void,
) => {
  try {
    const setup = setupOf(plan);
    let f = flow.createFlow(setup);
    /** 実行中の通信（画面の async 関数の代わり） */
    let inFlight: flow.FlowEffect | null = null;
    const baseCan = () => f.miss?.line != null && !f.judging;
    plan.ops.forEach((op, i) => {
      const ev = eventOf(plan, op, {
        board: f.session,
        revealed: f.reveal !== null,
        judging: f.judging,
        confirm: f.confirmGiveUp,
        line: f.line,
        waiting: f.ungradableAt !== null,
      });
      let event: flow.FlowEvent | null = null;
      switch (ev.k) {
        case 'none':
          break;
        case 'board':
          event = { k: 'board', ev: ev.ev };
          break;
        case 'reply':
          if (inFlight?.k === 'answer')
            event = {
              k: 'answered',
              move: inFlight.move,
              outcome: answerOf(ev.op, study.currentState(f.session)),
            };
          else if (inFlight?.k === 'giveUp')
            event = { k: 'gaveUp', outcome: giveUpOf(ev.op) };
          inFlight = null;
          break;
        case 'engine':
          event = { k: 'engine', phase: ev.phase };
          break;
        case 'exclude':
          // 画面と同じ: 送る前に案内を消し、失敗したら出す
          f = flow.stepFlow(f, { k: 'error', text: null }, setup, {
            baseCan,
          }).state;
          if (!ev.ok) event = { k: 'error', text: 'exclude failed' };
          break;
        default:
          event = { k: ev.k };
      }
      let effects: Effect[] = [];
      if (event !== null) {
        const step = flow.stepFlow(f, event, setup, { baseCan });
        f = step.state;
        for (const e of step.effects)
          if (e.k === 'answer' || e.k === 'giveUp') inFlight = e;
        effects = step.effects.map(effectOf);
      }
      observe(`op ${i}`, {
        line: f.line,
        board: sfenOf(f.session),
        plies: f.session.steps.length,
        choosing: study.isChoosingPromotion(f.session),
        judging: f.judging,
        revealed: f.reveal && {
          verdict: f.reveal.verdict,
          practice: f.reveal.practice,
          recorded: f.reveal.recorded,
          played: f.reveal.played,
        },
        miss: f.miss && {
          reason: f.miss.reason,
          hasLine: f.miss.line !== null,
        },
        recorded: f.recorded,
        confirm: f.confirmGiveUp,
        waiting: f.ungradableAt !== null,
        error: f.error,
        effects,
      } satisfies View);
    });
  } catch (e) {
    observe('error', String(e));
  }
};

// --- check ---

const LAW_RECORD = 'a drill is recorded once, and later answers are practice';
const LAW_BOARD = 'the board follows the judgement';
const LAW_GIVE_UP = 'giving up asks twice and sends only the settled line';

const compare =
  (law: string, pickOf: (v: View) => unknown) =>
  (
    plan: Plan,
    observations: ReadonlyArray<Observation>,
    expected: Expected,
  ): Verdict => {
    const thrown = differs(
      'error',
      law,
      observations.find((o) => o.checkpoint === 'error')?.value ?? null,
      null,
      'production threw',
    );
    if (thrown) return thrown;
    for (const [i, e] of expected.after.entries()) {
      const o = observations.find((x) => x.checkpoint === `op ${i}`)?.value as
        | View
        | undefined;
      const v = differs(
        `op ${i}`,
        law,
        o === undefined ? undefined : pickOf(o),
        pickOf(e.view),
        `after ${JSON.stringify(plan.ops[i])}`,
      );
      if (v) return v;
    }
    return pass;
  };

const checkRecord = compare(LAW_RECORD, (v) => ({
  recorded: v.recorded,
  revealed: v.revealed && {
    practice: v.revealed.practice,
    recorded: v.revealed.recorded,
    verdict: v.revealed.verdict,
  },
  records: v.effects.filter((e) => e.k === 'record'),
  practice: v.effects.flatMap((e) =>
    e.k === 'answer' || e.k === 'giveUp' ? [e.practice] : [],
  ),
}));
const checkBoard = compare(LAW_BOARD, (v) => ({
  line: v.line,
  board: v.board,
  plies: v.plies,
  choosing: v.choosing,
  judging: v.judging,
  miss: v.miss,
  waiting: v.waiting,
  error: v.error,
  played: v.revealed?.played ?? null,
  asks: v.effects.filter((e) => e.k === 'answer' || e.k === 'replay'),
}));
const checkGiveUp = compare(LAW_GIVE_UP, (v) => ({
  confirm: v.confirm,
  choosing: v.choosing,
  judging: v.judging,
  revealed: v.revealed !== null,
  error: v.error,
  sent: v.effects.filter((e) => e.k === 'giveUp'),
}));

// --- reach ---

const STATES = [
  'answered',
  'practice-answer',
  'kept',
  'kept-discarded',
  'retried',
  'failed',
  'continued',
  'missed',
  'missed-again',
  'done',
  'done-practice',
  'give-up-cancels-choice',
  'give-up-asked',
  'gave-up',
  'give-up-failed',
  'restart-after-reveal',
  'undo-turn',
  'choice-cancelled',
  'replayed',
  'give-up-drops-choice',
  'engine-not-ready',
  'engine-while-giving-up',
  'exclude-failed',
];

const reached = (
  _plan: Plan,
  _trace: ReadonlyArray<Observation>,
  expected: Expected,
) => new Set(expected.after.flatMap((a) => a.tags));

// --- 作った履歴 ---

const tap = (usi: string): Op => ({
  k: 'tap',
  n: 900 + (usi.charCodeAt(1) - 97) * 9 + (9 - Number(usi[0])),
});
const reply = (r: number, verdict = 0, wait = 0): Op => ({
  k: 'reply',
  r,
  verdict,
  wait,
});
/** 銀を 5c へ（成 / 不成を選ぶ） */
const silverUp = [tap('5d'), tap('5c')];
/** 歩を 9a へ（成るしかないので選ばずに判定へ） */
const pawnUp = [tap('9b'), tap('9a')];

const constructed: Array<{
  name: string;
  enters: string[];
  build: (h: History) => History;
}> = [
  {
    name: 'mate: continue, miss, practice answer, then done as practice and restart',
    enters: [
      'answered',
      'continued',
      'missed',
      'practice-answer',
      'missed-again',
      'done-practice',
      'restart-after-reveal',
      'undo-turn',
      'replayed',
    ],
    build: () => ({
      kind: 0,
      ops: [
        ...pawnUp,
        reply(2),
        { k: 'undoTurn' },
        ...pawnUp,
        reply(3),
        { k: 'nav', input: 'forward' },
        ...pawnUp,
        reply(3),
        ...pawnUp,
        reply(4),
        { k: 'restart' },
      ],
    }),
  },
  {
    name: 'best: a move waits for the engine, is retried, then the kept move is discarded by a tap',
    enters: [
      'kept',
      'engine-not-ready',
      'retried',
      'failed',
      'kept-discarded',
      'done',
    ],
    build: () => ({
      kind: 1,
      ops: [
        ...pawnUp,
        reply(1, 0, 3),
        { k: 'engine', phase: 0 },
        { k: 'engine', phase: 4 },
        reply(0),
        ...pawnUp,
        reply(1, 0, 3),
        tap('5d'),
        tap('5c'),
        { k: 'choose', promote: true },
        reply(4),
      ],
    }),
  },
  {
    name: 'mate: give up cancels a choice first, fails once, then reveals',
    enters: [
      'give-up-cancels-choice',
      'give-up-asked',
      'give-up-failed',
      'gave-up',
      'choice-cancelled',
      'give-up-drops-choice',
    ],
    build: () => ({
      kind: 0,
      ops: [
        ...silverUp,
        { k: 'giveUpAsk' },
        ...silverUp,
        { k: 'nav', input: 'back' },
        { k: 'giveUpAsk' },
        { k: 'giveUpCancel' },
        { k: 'giveUpAsk' },
        ...silverUp,
        { k: 'giveUp' },
        reply(1),
        { k: 'giveUpAsk' },
        { k: 'giveUp' },
        reply(0),
      ],
    }),
  },
  {
    name: 'best: give up while a move waits for the engine, and a failed exclude',
    enters: ['engine-while-giving-up', 'exclude-failed'],
    build: () => ({
      kind: 1,
      ops: [
        ...pawnUp,
        reply(1, 0, 3),
        { k: 'exclude', ok: false },
        { k: 'exclude', ok: true },
        { k: 'giveUpAsk' },
        { k: 'giveUp' },
        { k: 'engine', phase: 4 },
        reply(0),
      ],
    }),
  },
];

const histories = {
  arbitrary: historyArb,
  states: STATES,
  runs: 100,
  fixedSeeds: [20261211],
  constructed,
};

const corruptOp =
  (i: number, change: (v: View) => View) =>
  (trace: ReadonlyArray<Observation>) =>
    trace.map((o) =>
      o.checkpoint === `op ${i}` ? { ...o, value: change(o.value as View) } : o,
    );

oracleProperty({
  id: 'drill-record-once',
  owns: [
    'src/lib/drillFlow.ts#solveSession',
    'src/lib/drillFlow.ts#createFlow',
    'src/lib/drillFlow.ts#pendingMove',
    'src/lib/drillFlow.ts#stepFlow',
  ],
  law: {
    statement:
      'どの操作列でも、問題の記録は 1 回だけで、最初に間違えた・答えを見た・解き終えた時点の判定になる。記録した後の判定・答えを見るは練習として送り、数えない。解答後の表示は練習かどうかと、記録した判定を出す。',
    authority: 'prd/13 §6.2（記録は 1 問 1 回）、§7.6（この回）',
    limits: '「この回」の数え方そのもの（drillRound）は見ない。',
  },
  histories,
  resolve,
  model,
  reached,
  driver,
  check: checkRecord,
  calibrations: [
    {
      name: 'a practice answer is recorded again',
      law: LAW_RECORD,
      history: {
        constructed:
          'mate: continue, miss, practice answer, then done as practice and restart',
      },
      corrupt: corruptOp(12, (v) => ({
        ...v,
        effects: [...v.effects, { k: 'record', verdict: 'correct' }],
      })),
    },
  ],
});

oracleProperty({
  id: 'drill-board-follows-judgement',
  owns: [
    'src/lib/drillFlow.ts#solveSession',
    'src/lib/drillFlow.ts#createFlow',
    'src/lib/drillFlow.ts#pendingMove',
    'src/lib/drillFlow.ts#stepFlow',
  ],
  law: {
    statement:
      'どの操作列でも、指し終えた手は判定に送られ、判定の間は盤を叩いても何も起きない。判定できなければその手を盤から戻す。エンジンの準備を待つときだけ盤に残し、使えない状態から使える状態へ移ったら同じ手で 1 回だけ判定し直す。盤を叩いたら残した手を捨てる。詰みの指し継ぎは応手まで手順を進め、間違えたらその手を戻して案内（咎め筋があれば手送りで再生できる）を出し、解き終えたら答えた手順で解答後の表示へ移る。',
    authority:
      'prd/13 §5.2・§7.1（指したら判定する・エンジンの準備を待って判定し直す。2026-10-29）・§7.9（咎め筋の再生）',
    limits:
      '応答の中身は履歴として与える（応手・咎め筋は手番側の最初に動ける駒を動かす手で代える）。',
  },
  histories,
  resolve,
  model,
  reached,
  driver,
  check: checkBoard,
  calibrations: [
    {
      name: 'the kept move is not retried',
      law: LAW_BOARD,
      history: {
        constructed:
          'best: a move waits for the engine, is retried, then the kept move is discarded by a tap',
      },
      corrupt: corruptOp(4, (v) => ({ ...v, judging: false, effects: [] })),
    },
  ],
});

oracleProperty({
  id: 'drill-give-up',
  owns: [
    'src/lib/drillFlow.ts#solveSession',
    'src/lib/drillFlow.ts#createFlow',
    'src/lib/drillFlow.ts#pendingMove',
    'src/lib/drillFlow.ts#stepFlow',
  ],
  law: {
    statement:
      'どの操作列でも、答えを見るは 2 段の確認で、1 段目は確認を出すだけ（成 / 不成の選択待ちなら、その手の取り消し）。2 段目で確定した手順だけを送り、済んだら解答後の表示へ、失敗したら案内を出して解く画面に留まる。',
    authority:
      'prd/13 §7.1（答えを見る・2 段の確認）。Decision by Daiius (GitHub Daiius), 2026-12-10: 選択待ちの 1 段目も取り消し',
    limits: '確認のボタンの並び・文言は見ない。',
  },
  histories,
  resolve,
  model,
  reached,
  driver,
  check: checkGiveUp,
  calibrations: [
    {
      name: 'the first stage gives up at once',
      law: LAW_GIVE_UP,
      history: {
        constructed:
          'mate: give up cancels a choice first, fails once, then reveals',
      },
      corrupt: corruptOp(7, (v) => ({ ...v, confirm: false, judging: true })),
    },
  ],
});
