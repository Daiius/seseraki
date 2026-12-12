/**
 * 出題の解く画面の流れ（`lib/drillFlow.ts`）の oracle（TanStack Oracles。実験・枝 try/oracles）。
 *
 * ```ts
 * stepFlow(解く前, 盤で手を指し終えた)                 // → 判定中。その手の判定を頼む（answer）
 * stepFlow(判定中, { k: 'answered', 間違い })          // → その手を盤から戻し、案内を出す。最初の 1 回だけ記録する
 * stepFlow(判定中, { k: 'answered', 準備待ちの失敗 })   // → 手を盤に残す。エンジンが使えるようになったら同じ手で判定し直す
 * stepFlow(準備待ち, 盤を叩いた)                        // → 残した手を捨てる
 * stepFlow(選択待ち, { k: 'giveUpAsk' })                // → その手の取り消し（確認はまだ出さない）
 * ```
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
 * 盤は画面と同じく本物（`stepFlow` → 盤の殻 → `lib/study.ts` のルールどおりのモード）で動かし、出題の解く前の盤を
 * 通しで見る。履歴は「どの手を指すか」の粒度で書き、driver がそれを盤のタップ（駒 → 行き先、持ち駒 → 行き先、
 * 任意成りなら成 / 不成）に変える。
 *
 * 🔒 **model は本番（`lib/study.ts`・`lib/boardShell.ts`・`lib/drillFlow.ts`）を import しない**（ORC-002）。
 * 盤の局面・指せる手・成れるか / 成らなければいけないかは `shared`（`applyMove`・`moveDestinations`・`dropDestinations`・
 * `canPromoteMove`・`mustPromoteMove`）から自分で組み立てる。`shared` は盤の規則の出所で（prd/12 §3.2・prd/13 §7.1）、
 * その約束はこの oracle の外にある（study.oracle と同じ扱い）。
 *
 * 範囲外。盤の殻の組み立て（検討盤の手順・再生）は boardShell.oracle、検討盤の規則は study.oracle が見る。
 * 通信の中身（`requestAnswer` が何を返すか）は drillApi のテストが見る。ここでは結果を履歴として与える。
 */
import fc from 'fast-check';
import { differs, oracleProperty, pass, type Observation, type Verdict } from '@tanstack/oracles';
import {
  applyMove,
  canPromoteMove,
  dropDestinations,
  handCount,
  moveDestinations,
  mustPromoteMove,
  parseSfen,
  pieceAt,
  positionSfen,
  type BoardState,
  type HandPieceKind,
  type SquareRef,
} from 'shared';
import type { BrowserAnalysisPhase } from '../browserAnalysis/store';
import type { AnswerOutcome, Reveal } from '../drillApi';
import type { NavInput } from '../boardNav';
import * as study from '../study';
import * as flow from '../drillFlow';

// --- 起点と盤の道具（shared だけで組み立てる） ---

/** 詰将棋の起点（歩は成るしかない手、銀は成 / 不成を選ぶ手がある。持ち駒は桂と金） */
const START = parseSfen('4k4/P8/9/4S4/9/9/7p1/9/4K4 b NGp 1')!;
const KINDS = ['mate', 'best'] as const;
const PHASES: BrowserAnalysisPhase[] = ['off', 'unsupported', 'no-engine', 'needs-consent', 'idle', 'loading', 'analyzing', 'error'];
const USABLE = new Set<BrowserAnalysisPhase>(['idle', 'loading', 'analyzing']);
const VERDICTS: Reveal['verdict'][] = ['correct', 'close', 'wrong'];
const HAND_KINDS: HandPieceKind[] = ['R', 'B', 'G', 'S', 'N', 'L', 'P'];

const usiSq = ({ row, col }: SquareRef) => `${9 - col}${String.fromCharCode(97 + row)}`;
const sqOfUsi = (usi: string): SquareRef => ({ row: usi.charCodeAt(1) - 97, col: 9 - Number(usi[0]) });
const sqOfIndex = (n: number): SquareRef => ({ row: Math.floor(n / 9) % 9, col: n % 9 });
const play = (state: BoardState, moves: readonly string[]) => moves.reduce((s, m) => applyMove(s, m), state);

/** 手番側が指せる手（成りの印なし）。盤の駒の移動、続いて持ち駒を打つ手 */
const movesOf = (s: BoardState): string[] => {
  const moves: string[] = [];
  for (let n = 0; n < 81; n++) {
    const q = sqOfIndex(n);
    if (pieceAt(s, q)?.side !== s.sideToMove) continue;
    for (const d of moveDestinations(s, q)) moves.push(`${usiSq(q)}${usiSq(d)}`);
  }
  for (const k of HAND_KINDS) {
    if (handCount(s, s.sideToMove, k) === 0) continue;
    for (const d of dropDestinations(s, s.sideToMove, k)) moves.push(`${k}*${usiSq(d)}`);
  }
  return moves;
};

/** 手番側の最初に指せる手（テストの道具。応手・咎め筋の代わり）。無ければ null */
const firstMove = (s: BoardState): string | null => movesOf(s)[0] ?? null;

/** 手番側の駒が無いマス（叩いても何も選ばない。テストの道具） */
const strayOf = (states: BoardState[], n: number): SquareRef => {
  const free: SquareRef[] = [];
  for (let i = 0; i < 81; i++) {
    const q = sqOfIndex(i);
    if (states.every((s) => pieceAt(s, q)?.side !== s.sideToMove)) free.push(q);
  }
  return free[n % free.length];
};

// --- 履歴 ---

type Op =
  /** 指せる手の n 番目を指す。任意成りなら `hold` で選択待ちのまま止め、そうでなければ `promote` で選ぶ */
  | { k: 'play'; n: number; hold: boolean; promote: boolean }
  /** 作った履歴が使う: 手を名指しで指す */
  | { k: 'playUsi'; usi: string; hold: boolean; promote: boolean }
  /** 手番側の駒が無いマスを叩く */
  | { k: 'stray'; n: number }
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
  { weight: 10, arbitrary: fc.record({ k: fc.constant('play' as const), n: fc.nat(200), hold: fc.boolean(), promote: fc.boolean() }) },
  {
    weight: 1,
    arbitrary: fc.record({
      k: fc.constant('playUsi' as const),
      usi: fc.constantFrom('9b9a', '5d5c', 'G*5b', 'N*4c'),
      hold: fc.boolean(),
      promote: fc.boolean(),
    }),
  },
  { weight: 2, arbitrary: fc.record({ k: fc.constant('stray' as const), n: fc.nat(80) }) },
  { weight: 2, arbitrary: fc.record({ k: fc.constant('choose' as const), promote: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('cancel' as const) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('exclude' as const), ok: fc.boolean() }) },
  {
    weight: 2,
    arbitrary: fc.record({ k: fc.constant('nav' as const), input: fc.constantFrom<NavInput>('back', 'forward', 'first', 'last', 'escape') }),
  },
  { weight: 8, arbitrary: fc.record({ k: fc.constant('reply' as const), r: fc.nat(4), verdict: fc.nat(2), wait: fc.nat(PHASES.length - 1) }) },
  { weight: 3, arbitrary: fc.record({ k: fc.constant('engine' as const), phase: fc.nat(PHASES.length - 1) }) },
  {
    weight: 4,
    arbitrary: fc.record({
      k: fc.constantFrom('giveUpAsk' as const, 'giveUpCancel' as const, 'giveUp' as const, 'restart' as const, 'undoTurn' as const),
    }),
  },
);

const historyArb: fc.Arbitrary<History> = fc.record({ kind: fc.nat(1), ops: fc.array(opArb, { maxLength: 25 }) });

type Plan = History;
const resolve = (h: History): Plan => h;
const setupOf = (plan: Plan): flow.FlowSetup => ({ start: START, kind: KINDS[plan.kind] });

/** 判定の応答（テストの道具）。指し継ぎ・咎め筋の手は答えた後の局面から作る。応手が無ければ解き終えた扱い */
const revealOf = (verdict: Reveal['verdict']): Reveal => ({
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
const answerOf = (op: Extract<Op, { k: 'reply' }>, after: BoardState): Exclude<AnswerOutcome, { kind: 'aborted' }> => {
  const reply = firstMove(after);
  switch (op.r) {
    case 0:
      return { kind: 'fail', text: 'fail', waitEngineFrom: null };
    case 1:
      return { kind: 'fail', text: 'wait', waitEngineFrom: PHASES[op.wait] };
    case 2:
      return reply !== null ? { kind: 'continue', reply } : { kind: 'done', result: revealOf(VERDICTS[op.verdict]) };
    case 3:
      return { kind: 'miss', reason: op.verdict % 2 === 0 ? 'not_check' : 'no_mate', refutation: reply !== null ? [reply] : [] };
    default:
      return { kind: 'done', result: revealOf(VERDICTS[op.verdict]) };
  }
};
const giveUpOf = (op: Extract<Op, { k: 'reply' }>): { kind: 'done'; result: Reveal } | { kind: 'error'; text: string } =>
  op.r % 2 === 1 ? { kind: 'error', text: 'give-up failed' } : { kind: 'done', result: revealOf('wrong') };

// --- 計画（画面に出ている操作だけ） ---
//
// 盤の操作は解答後の表示の前だけ（解答後は検討盤で、この流れの外）。答えを見る・1 手戻すは解く前で判定中でないとき、
// 確認の 2 ボタンは確認を出しているとき、最初から・除外は判定中でないとき、応答は通信が走っているとき、エンジンの状態は
// 準備待ちの手が盤にあるとき（`FlowEvent` の JSDoc）。

/** 画面に出ているもの（model と driver がそれぞれ自分の状態から作る） */
interface Screen {
  /** 確定した手順の局面 */
  solving: BoardState;
  /** 盤に出ている局面 */
  shown: BoardState;
  choosing: boolean;
  revealed: boolean;
  judging: boolean;
  confirm: boolean;
  line: string[];
  waiting: boolean;
}

type Act =
  | { k: 'none' }
  /** 盤で 1 手指す（`usi` は成りの印なし）。任意成りなら `hold` で止めるか `promote` で選ぶ */
  | { k: 'move'; usi: string; hold: boolean; promote: boolean }
  /** 盤を 1 回叩く（何も選ばないマス） */
  | { k: 'tap'; square: SquareRef }
  | { k: 'choose'; promote: boolean }
  | { k: 'cancel' }
  | { k: 'nav'; input: NavInput }
  | { k: 'reply'; op: Extract<Op, { k: 'reply' }> }
  | { k: 'engine'; phase: BrowserAnalysisPhase }
  | { k: 'exclude'; ok: boolean }
  | { k: 'giveUpAsk' | 'giveUpCancel' | 'giveUp' | 'restart' | 'undoTurn' };

const actOf = (plan: Plan, op: Op, v: Screen): Act => {
  const solvingNow = !v.revealed && !v.judging;
  switch (op.k) {
    case 'play':
    case 'playUsi': {
      if (v.revealed) return { k: 'none' };
      // 選択待ち・判定中に盤を叩くのは 1 回のタップ（取り消し / 何も起きない）
      if (v.choosing || v.judging) return { k: 'tap', square: strayOf([v.shown, v.solving], op.k === 'play' ? op.n : 0) };
      // 手は確定した手順の局面から選ぶ（準備待ちの手が盤にあれば、最初のタップでそれが捨てられる）
      const moves = movesOf(v.solving);
      if (moves.length === 0) return { k: 'none' };
      // 名指しの手が今の局面で指せなければ何もしない
      if (op.k === 'playUsi' && !moves.includes(op.usi)) return { k: 'none' };
      const usi = op.k === 'play' ? moves[op.n % moves.length] : op.usi;
      return { k: 'move', usi, hold: op.hold, promote: op.promote };
    }
    case 'stray':
      return v.revealed ? { k: 'none' } : { k: 'tap', square: strayOf([v.shown, v.solving], op.n) };
    case 'choose':
      return v.choosing && !v.revealed ? { k: 'choose', promote: op.promote } : { k: 'none' };
    case 'cancel':
      return v.choosing && !v.revealed ? { k: 'cancel' } : { k: 'none' };
    case 'nav':
      return v.revealed ? { k: 'none' } : { k: 'nav', input: op.input };
    case 'reply':
      return v.judging ? { k: 'reply', op } : { k: 'none' };
    case 'engine':
      return v.waiting ? { k: 'engine', phase: PHASES[op.phase] } : { k: 'none' };
    case 'exclude':
      return v.judging ? { k: 'none' } : op;
    case 'giveUpAsk':
      return solvingNow && !v.confirm ? { k: 'giveUpAsk' } : { k: 'none' };
    case 'giveUpCancel':
    case 'giveUp':
      return solvingNow && v.confirm ? { k: op.k } : { k: 'none' };
    case 'restart':
      return v.judging ? { k: 'none' } : { k: 'restart' };
    case 'undoTurn':
      return solvingNow && plan.kind === 0 && v.line.length >= 2 ? { k: 'undoTurn' } : { k: 'none' };
  }
};

// --- 観測 ---

type Effect =
  | { k: 'answer'; move: string; line: string[]; practice: boolean; prepareEngine: boolean }
  | { k: 'giveUp'; line: string[]; practice: boolean }
  | { k: 'record'; verdict: Reveal['verdict'] }
  | { k: 'replay' }
  | { k: 'unknown' };

interface View {
  line: string[];
  board: string;
  plies: number;
  choosing: boolean;
  judging: boolean;
  revealed: { verdict: string; practice: boolean; recorded: string | null; played: string[] } | null;
  miss: { reason: string; hasLine: boolean } | null;
  recorded: string | null;
  confirm: boolean;
  waiting: boolean;
  error: string | null;
  effects: Effect[];
}

// --- model ---
//
// 流れを自分の言葉で持つ: 盤は「確定した手順」と「盤に出ている確定前の 1 手」（選択待ちなら不成の形）、待っている通信
// （判定か答えを見るか）、エンジン待ちで盤に残した手を明示する。局面は `shared` の `applyMove` で作る。

interface M {
  line: string[];
  /** 盤に出ている確定前の 1 手。`choosing` なら任意成りの選択待ち（盤には不成の形で出る） */
  pending: { move: string; choosing: boolean } | null;
  waitingFor: { k: 'answer'; move: string } | { k: 'giveUp' } | null;
  /** エンジン待ちで盤に残した手（`pending` に出ている）と、そのときのエンジンの状態 */
  kept: BrowserAnalysisPhase | null;
  revealed: View['revealed'];
  miss: View['miss'];
  recorded: Reveal['verdict'] | null;
  confirm: boolean;
  error: string | null;
}

const solvingOf = (m: M) => play(START, m.line);
const shownOf = (m: M) => play(START, m.pending ? [...m.line, m.pending.move] : m.line);
const screenOfModel = (m: M): Screen => ({
  solving: solvingOf(m),
  shown: shownOf(m),
  choosing: m.pending?.choosing === true,
  revealed: m.revealed !== null,
  judging: m.waitingFor !== null,
  confirm: m.confirm,
  line: m.line,
  waiting: m.kept !== null,
});

const stepModel = (plan: Plan, m: M, act: Act, tags: Set<string>): { m: M; effects: Effect[] } => {
  const none = { m, effects: [] as Effect[] };
  const practice = m.recorded !== null;
  const choosing = m.pending?.choosing === true;
  /** 記録（1 問 1 回） */
  const recordOf = (verdict: Reveal['verdict']) =>
    practice ? { recorded: m.recorded, effects: [] as Effect[] } : { recorded: verdict, effects: [{ k: 'record', verdict }] as Effect[] };
  /** この手で判定を始める */
  const ask = (base: M, move: string): { m: M; effects: Effect[] } => {
    tags.add('answered');
    if (practice) tags.add('practice-answer');
    return {
      m: { ...base, pending: { move, choosing: false }, waitingFor: { k: 'answer', move }, kept: null, miss: null, confirm: false, error: null },
      effects: [{ k: 'answer', move, line: [...base.line, move], practice, prepareEngine: plan.kind === 0 }],
    };
  };
  /** 選択待ちの手の取り消し（盤・駒台・手送りのどれも。決定・2026-12-10） */
  const cancelChoice = () => {
    tags.add('choice-cancelled');
    return { m: { ...m, pending: null }, effects: [] as Effect[] };
  };
  /** 盤を叩いたら、エンジン待ちで残した手を捨てる */
  const discardKept = (): M => {
    if (m.kept === null) return m;
    tags.add('kept-discarded');
    return { ...m, pending: null, kept: null, error: null };
  };
  const reset = (line: string[]): M => ({ ...m, line, pending: null, miss: null, error: null, kept: null, confirm: false });

  switch (act.k) {
    case 'none':
      return none;
    case 'tap':
      if (m.waitingFor !== null) return none;
      if (choosing) return cancelChoice();
      return { m: discardKept(), effects: [] };
    case 'move': {
      const base = discardKept();
      const solving = solvingOf(base);
      if (mustPromoteMove(solving, act.usi)) return ask(base, `${act.usi}+`);
      if (!canPromoteMove(solving, act.usi)) return ask(base, act.usi);
      if (act.hold) {
        tags.add('holding-choice');
        return { m: { ...base, pending: { move: act.usi, choosing: true } }, effects: [] };
      }
      return ask(base, act.promote ? `${act.usi}+` : act.usi);
    }
    case 'choose':
      tags.add('choice-made');
      return ask(m, act.promote ? `${m.pending!.move}+` : m.pending!.move);
    case 'cancel':
      return cancelChoice();
    case 'nav':
      if (choosing) return cancelChoice();
      // 手送りの持ち主は不正解の後の手順の再生。咎め筋があり、判定中でないときだけ動く（テストの道具の `baseCan`）
      if (act.input === 'escape' || m.miss?.hasLine !== true || m.waitingFor !== null) return none;
      tags.add('replayed');
      return { m, effects: [{ k: 'replay' }] };
    case 'reply': {
      const w = m.waitingFor;
      if (w === null) return none;
      if (w.k === 'giveUp') {
        const o = giveUpOf(act.op);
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
            pending: null,
            miss: null,
            kept: null,
            revealed: { verdict: 'wrong', practice, recorded: r.recorded, played: m.line },
          },
          effects: r.effects,
        };
      }
      const o = answerOf(act.op, shownOf(m));
      switch (o.kind) {
        case 'fail':
          if (o.waitEngineFrom !== null) {
            tags.add('kept');
            return { m: { ...m, waitingFor: null, error: o.text, kept: o.waitEngineFrom }, effects: [] };
          }
          tags.add('failed');
          return { m: { ...m, waitingFor: null, error: o.text, pending: null }, effects: [] };
        case 'continue': {
          tags.add(w.move.includes('*') ? 'continued-after-drop' : 'continued');
          return { m: { ...m, waitingFor: null, line: [...m.line, w.move, o.reply], pending: null }, effects: [] };
        }
        case 'miss': {
          tags.add(practice ? 'missed-again' : 'missed');
          const r = recordOf('wrong');
          return {
            m: { ...m, waitingFor: null, recorded: r.recorded, miss: { reason: o.reason, hasLine: o.refutation.length > 0 }, pending: null },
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
              revealed: { verdict: o.result.verdict, practice, recorded: r.recorded, played: [...m.line, w.move] },
            },
            effects: r.effects,
          };
        }
      }
      return none;
    }
    case 'engine': {
      if (m.kept === null) return none;
      if (m.waitingFor !== null) {
        tags.add('engine-while-giving-up');
        return none;
      }
      if (USABLE.has(m.kept) || !USABLE.has(act.phase)) {
        tags.add('engine-not-ready');
        return none;
      }
      tags.add('retried');
      return ask(m, m.pending!.move);
    }
    case 'exclude':
      if (!act.ok) tags.add('exclude-failed');
      return { m: { ...m, error: act.ok ? null : 'exclude failed' }, effects: [] };
    case 'giveUpAsk':
      if (choosing) {
        tags.add('give-up-cancels-choice');
        return { m: { ...m, pending: null }, effects: [] };
      }
      return { m: { ...m, confirm: true }, effects: [] };
    case 'giveUpCancel':
      return { m: { ...m, confirm: false }, effects: [] };
    case 'giveUp':
      tags.add('give-up-asked');
      if (choosing) tags.add('give-up-drops-choice');
      return {
        m: { ...m, confirm: false, waitingFor: { k: 'giveUp' }, error: null, pending: choosing ? null : m.pending },
        effects: [{ k: 'giveUp', line: m.line, practice }],
      };
    case 'restart':
      if (m.revealed !== null) tags.add('restart-after-reveal');
      return { m: { ...reset([]), revealed: null }, effects: [] };
    case 'undoTurn':
      tags.add('undo-turn');
      return { m: reset(m.line.slice(0, -2)), effects: [] };
  }
};

const viewOfModel = (m: M, effects: Effect[]): View => ({
  line: m.line,
  board: positionSfen(shownOf(m)),
  plies: 1 + m.line.length + (m.pending ? 1 : 0),
  choosing: m.pending?.choosing === true,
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
  let m: M = { line: [], pending: null, waitingFor: null, kept: null, revealed: null, miss: null, recorded: null, confirm: false, error: null };
  const after: Expected['after'] = [];
  for (const op of plan.ops) {
    const tags = new Set<string>();
    const step = stepModel(plan, m, actOf(plan, op, screenOfModel(m)), tags);
    m = step.m;
    after.push({ view: viewOfModel(m, step.effects), tags: [...tags] });
  }
  return { after };
};

// --- driver ---
//
// 画面（`DrillRunner`）と同じ組み立て: 盤のタップ・成 / 不成・手送りは `{ k: 'board' }` で、ほかは同名の出来事で
// `stepFlow` に渡す。依頼は画面が実行して結果を `answered` / `gaveUp` で戻し、エンジンの状態は待っている間だけ流す。

const effectOf = (e: flow.FlowEffect): Effect => {
  switch (e.k) {
    case 'answer':
      return { k: 'answer', move: e.move, line: e.line, practice: e.practice, prepareEngine: e.prepareEngine };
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

const driver = (plan: Plan, observe: (checkpoint: string, value: unknown) => void) => {
  try {
    const setup = setupOf(plan);
    let f = flow.createFlow(setup);
    /** 実行中の通信（画面の async 関数の代わり） */
    let inFlight: flow.FlowEffect | null = null;
    const baseCan = () => f.miss?.line != null && !f.judging;
    let effects: Effect[] = [];
    const send = (event: flow.FlowEvent) => {
      const step = flow.stepFlow(f, event, setup, { baseCan });
      f = step.state;
      for (const e of step.effects) if (e.k === 'answer' || e.k === 'giveUp') inFlight = e;
      effects.push(...step.effects.map(effectOf));
    };
    const board = (ev: Parameters<typeof flow.stepFlow>[1] & { k: 'board' }) => send(ev);
    plan.ops.forEach((op, i) => {
      effects = [];
      const act = actOf(plan, op, {
        solving: play(START, f.line),
        shown: study.currentState(f.session),
        choosing: study.isChoosingPromotion(f.session),
        revealed: f.reveal !== null,
        judging: f.judging,
        confirm: f.confirmGiveUp,
        line: f.line,
        waiting: f.ungradableAt !== null,
      });
      switch (act.k) {
        case 'none':
          break;
        case 'tap':
          board({ k: 'board', ev: { k: 'square', square: act.square } });
          break;
        case 'move': {
          const drop = act.usi.match(/^([PLNSGBR])\*(..)$/);
          if (drop) {
            const side = play(START, f.line).sideToMove;
            board({ k: 'board', ev: { k: 'hand', side, kind: drop[1] as HandPieceKind } });
            board({ k: 'board', ev: { k: 'square', square: sqOfUsi(drop[2]) } });
          } else {
            board({ k: 'board', ev: { k: 'square', square: sqOfUsi(act.usi.slice(0, 2)) } });
            board({ k: 'board', ev: { k: 'square', square: sqOfUsi(act.usi.slice(2, 4)) } });
          }
          // 任意成りなら盤の上で成 / 不成を選ぶ（止めるなら選ばない）
          if (study.isChoosingPromotion(f.session) && !act.hold) board({ k: 'board', ev: { k: 'choose', promote: act.promote } });
          break;
        }
        case 'choose':
          board({ k: 'board', ev: { k: 'choose', promote: act.promote } });
          break;
        case 'cancel':
          board({ k: 'board', ev: { k: 'cancelChoice' } });
          break;
        case 'nav':
          board({ k: 'board', ev: { k: 'nav', input: act.input, via: act.input === 'escape' ? 'key' : 'button' } });
          break;
        case 'reply': {
          const req: flow.FlowEffect | null = inFlight;
          inFlight = null;
          if (req?.k === 'answer') send({ k: 'answered', move: req.move, outcome: answerOf(act.op, study.currentState(f.session)) });
          else if (req?.k === 'giveUp') send({ k: 'gaveUp', outcome: giveUpOf(act.op) });
          break;
        }
        case 'engine':
          send({ k: 'engine', phase: act.phase });
          break;
        case 'exclude':
          // 画面と同じ: 送る前に案内を消し、失敗したら出す
          send({ k: 'error', text: null });
          if (!act.ok) send({ k: 'error', text: 'exclude failed' });
          break;
        default:
          send({ k: act.k });
      }
      observe(`op ${i}`, {
        line: f.line,
        board: positionSfen(study.currentState(f.session)),
        plies: f.session.steps.length,
        choosing: study.isChoosingPromotion(f.session),
        judging: f.judging,
        revealed: f.reveal && { verdict: f.reveal.verdict, practice: f.reveal.practice, recorded: f.reveal.recorded, played: f.reveal.played },
        miss: f.miss && { reason: f.miss.reason, hasLine: f.miss.line !== null },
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
  (plan: Plan, observations: ReadonlyArray<Observation>, expected: Expected): Verdict => {
    const thrown = differs('error', law, observations.find((o) => o.checkpoint === 'error')?.value ?? null, null, 'production threw');
    if (thrown) return thrown;
    for (const [i, e] of expected.after.entries()) {
      const o = observations.find((x) => x.checkpoint === `op ${i}`)?.value as View | undefined;
      const v = differs(`op ${i}`, law, o === undefined ? undefined : pickOf(o), pickOf(e.view), `after ${JSON.stringify(plan.ops[i])}`);
      if (v) return v;
    }
    return pass;
  };

const checkRecord = compare(LAW_RECORD, (v) => ({
  recorded: v.recorded,
  revealed: v.revealed && { practice: v.revealed.practice, recorded: v.revealed.recorded, verdict: v.revealed.verdict },
  records: v.effects.filter((e) => e.k === 'record'),
  practice: v.effects.flatMap((e) => (e.k === 'answer' || e.k === 'giveUp' ? [e.practice] : [])),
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
  asks: v.effects.filter((e) => e.k === 'answer' || e.k === 'replay' || e.k === 'unknown'),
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
  'holding-choice',
  'choice-made',
  'kept',
  'kept-discarded',
  'retried',
  'failed',
  'continued',
  'continued-after-drop',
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

const reached = (_plan: Plan, _trace: ReadonlyArray<Observation>, expected: Expected) => new Set(expected.after.flatMap((a) => a.tags));

// --- 作った履歴 ---

const reply = (r: number, verdict = 0, wait = 0): Op => ({ k: 'reply', r, verdict, wait });
const go = (usi: string, hold = false, promote = true): Op => ({ k: 'playUsi', usi, hold, promote });
/** 歩を 9a へ（成るしかないので選ばずに判定へ） */
const pawnUp = go('9b9a');
/** 銀を 5c へ（成 / 不成を選ぶ） */
const silverHold = go('5d5c', true);

const constructed: Array<{ name: string; enters: string[]; build: (h: History) => History }> = [
  {
    name: 'mate: continue after a drop, miss, practice answer, then done as practice and restart',
    enters: [
      'answered',
      'continued',
      'continued-after-drop',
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
        go('G*5b'),
        reply(2),
        { k: 'undoTurn' },
        pawnUp,
        reply(2),
        { k: 'undoTurn' },
        pawnUp,
        reply(3),
        { k: 'nav', input: 'forward' },
        pawnUp,
        reply(3),
        pawnUp,
        reply(4),
        { k: 'restart' },
      ],
    }),
  },
  {
    name: 'best: a move waits for the engine, is retried, then the kept move is discarded by a tap',
    enters: ['kept', 'engine-not-ready', 'retried', 'failed', 'kept-discarded', 'holding-choice', 'choice-made', 'done'],
    build: () => ({
      kind: 1,
      ops: [
        pawnUp,
        reply(1, 0, 3),
        { k: 'engine', phase: 0 },
        { k: 'engine', phase: 4 },
        reply(0),
        pawnUp,
        reply(1, 0, 3),
        { k: 'stray', n: 0 },
        silverHold,
        { k: 'choose', promote: true },
        reply(4),
      ],
    }),
  },
  {
    name: 'mate: give up cancels a choice first, fails once, then reveals',
    enters: ['give-up-cancels-choice', 'give-up-asked', 'give-up-failed', 'gave-up', 'choice-cancelled', 'give-up-drops-choice'],
    build: () => ({
      kind: 0,
      ops: [
        silverHold,
        { k: 'giveUpAsk' },
        silverHold,
        { k: 'nav', input: 'back' },
        { k: 'giveUpAsk' },
        { k: 'giveUpCancel' },
        { k: 'giveUpAsk' },
        silverHold,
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
        pawnUp,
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

const histories = { arbitrary: historyArb, states: STATES, runs: 100, fixedSeeds: [20261211], constructed };

const corruptOp =
  (i: number, change: (v: View) => View) => (trace: ReadonlyArray<Observation>) =>
    trace.map((o) => (o.checkpoint === `op ${i}` ? { ...o, value: change(o.value as View) } : o));

oracleProperty({
  id: 'drill-record-once',
  owns: ['src/lib/drillFlow.ts#solveSession', 'src/lib/drillFlow.ts#createFlow', 'src/lib/drillFlow.ts#pendingMove', 'src/lib/drillFlow.ts#stepFlow'],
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
      history: { constructed: 'mate: continue after a drop, miss, practice answer, then done as practice and restart' },
      corrupt: corruptOp(12, (v) => ({ ...v, effects: [...v.effects, { k: 'record', verdict: 'correct' }] })),
    },
  ],
});

oracleProperty({
  id: 'drill-board-follows-judgement',
  owns: ['src/lib/drillFlow.ts#solveSession', 'src/lib/drillFlow.ts#createFlow', 'src/lib/drillFlow.ts#pendingMove', 'src/lib/drillFlow.ts#stepFlow'],
  law: {
    statement:
      'どの操作列でも、指し終えた手は判定に送られ、判定の間は盤を叩いても何も起きない。判定できなければその手を盤から戻す。エンジンの準備を待つときだけ盤に残し、使えない状態から使える状態へ移ったら同じ手で 1 回だけ判定し直す。盤を叩いたら残した手を捨てる。詰みの指し継ぎは応手まで手順を進め、間違えたらその手を戻して案内（咎め筋があれば手送りで再生できる）を出し、解き終えたら答えた手順で解答後の表示へ移る。盤は確定した手順に確定前の 1 手（選択待ちなら不成の形）を足した局面を出す。',
    authority: 'prd/13 §5.2・§7.1（指したら判定する・エンジンの準備を待って判定し直す。2026-10-29）・§7.9（咎め筋の再生）',
    limits: '応答の中身は履歴として与える（応手・咎め筋は手番側の最初に指せる手で代える）。王手放置の手は弾かない（`moveDestinations` の範囲）。',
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
      history: { constructed: 'best: a move waits for the engine, is retried, then the kept move is discarded by a tap' },
      corrupt: corruptOp(3, (v) => ({ ...v, judging: false, effects: [] })),
    },
  ],
});

oracleProperty({
  id: 'drill-give-up',
  owns: ['src/lib/drillFlow.ts#solveSession', 'src/lib/drillFlow.ts#createFlow', 'src/lib/drillFlow.ts#pendingMove', 'src/lib/drillFlow.ts#stepFlow'],
  law: {
    statement:
      'どの操作列でも、答えを見るは 2 段の確認で、1 段目は確認を出すだけ（成 / 不成の選択待ちなら、その手の取り消し）。2 段目で確定した手順だけを送り、済んだら解答後の表示へ、失敗したら案内を出して解く画面に留まる。',
    authority: 'prd/13 §7.1（答えを見る・2 段の確認）。Decision by Daiius (GitHub Daiius), 2026-12-10: 選択待ちの 1 段目も取り消し',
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
      history: { constructed: 'mate: give up cancels a choice first, fails once, then reveals' },
      corrupt: corruptOp(4, (v) => ({ ...v, confirm: false, judging: true })),
    },
  ],
});
