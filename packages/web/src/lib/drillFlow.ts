/**
 * 出題の解く画面の流れ（prd/13 §7.1・§7.6・§7.9）。解く → 判定待ち → 指し継ぎ / 不正解 / 解答後、答えを見る、
 * エンジンの準備待ち、記録（1 問 1 回）。描画にも通信にも触れない純粋な部分。
 *
 * 🔒 **盤そのものは盤の殻（`lib/boardShell.ts` の `SOLVE_POLICY`）に任せる**。ここが持つのは、殻の外の出題だけの事情
 * （確定した手順 `line`・判定中・不正解の案内・記録・エンジン待ち）と、画面への依頼（{@link FlowEffect}: 判定・答えを見る・
 * 記録・手順の再生）。画面（`components/DrillRunner.tsx`）は依頼を実行し、結果を {@link FlowEvent} として戻す。
 * 検査は `lib/__tests__/drillFlow.oracle.test.ts`。
 */
import type { BoardState } from 'shared';
import type { NavAction } from './keyboardNav';
import type { BrowserAnalysisPhase } from './browserAnalysis/store';
import type { AnswerOutcome, Drill, Reveal } from './drillApi';
import {
  lineAfterUndoTurn,
  retriesAfterEngineReady,
  type MissReason,
} from './drillAnswer';
import { missLine, type ReplayLine } from './drillReplay';
import {
  applyStudyMoves,
  currentState,
  isChoosingPromotion,
  lastMove,
  type StudySession,
} from './study';
import {
  createShell,
  NO_KEYS,
  SOLVE_POLICY,
  stepShell,
  type ShellContext,
  type ShellEvent,
} from './boardShell';

export type Verdict = Reveal['verdict'];

/** 詰将棋で間違えた手の案内（その手は盤から取り消してある） */
export interface Miss {
  reason: MissReason;
  /** 咎め筋（解いている局面から、間違えた手と受けの手。prd/13 §7.9）。無ければ null */
  line: ReplayLine | null;
}

/** 解答後に出すもの（`DrillResult` の `Shown`） */
export interface FlowReveal extends Reveal {
  practice: boolean;
  recorded: Verdict | null;
  /** 答えた時点で盤に出ていた、出題局面からの手順（答えた手まで。手順の再生の起点。prd/13 §7.9） */
  played: string[];
}

export interface DrillFlow {
  /** 出題局面からの確定した手順（受方の応手を含む。prd/13 §5.3） */
  line: string[];
  /** 盤（確定した手順 + 確定前の 1 手） */
  session: StudySession;
  reveal: FlowReveal | null;
  judging: boolean;
  /** 詰将棋で間違えた手の案内（次に指すと消える） */
  miss: Miss | null;
  /** この問題で記録した判定。🔒 **記録は 1 問 1 回**——以後は練習（`practice`）で送る（prd/13 §6.2） */
  recorded: Verdict | null;
  /** 「答えを見る」の 1 段目を押した */
  confirmGiveUp: boolean;
  /** この端末のエンジンで採点できなかったときのエンジンの状態。答えた手は盤に残し、準備ができたら判定し直す（prd/13 §7.1） */
  ungradableAt: BrowserAnalysisPhase | null;
  error: string | null;
}

/** 出題ごとに変わらないもの */
export interface FlowSetup {
  start: BoardState;
  kind: Drill['kind'];
}

/**
 * 画面から届く出来事。🔒 **画面に出ている操作だけが届く**（前提。`stepFlow` は確かめ直さない）:
 * 盤・駒台・答えを見る・1 手戻すは解く前（解答後の表示が無い）で判定中でないとき（盤と手送りは判定中も届く）、
 * 1 手戻すは戻せる手順があるとき、最初からは判定中でないとき、判定・答えを見るの結果はその通信が走っているとき、
 * エンジンの状態はエンジン待ちの手が盤にあるとき
 */
export type FlowEvent =
  /** 盤・駒台・成 / 不成・手送り（殻へ渡す） */
  | { k: 'board'; ev: ShellEvent }
  /** 判定の結果（画面を離れて取り下げたものは渡さない） */
  | {
      k: 'answered';
      move: string;
      outcome: Exclude<AnswerOutcome, { kind: 'aborted' }>;
    }
  | { k: 'giveUpAsk' }
  | { k: 'giveUpCancel' }
  | { k: 'giveUp' }
  | {
      k: 'gaveUp';
      outcome:
        | { kind: 'done'; result: Reveal }
        | { kind: 'error'; text: string };
    }
  | { k: 'restart' }
  | { k: 'undoTurn' }
  /** エンジンの状態が変わった */
  | { k: 'engine'; phase: BrowserAnalysisPhase }
  /** 画面の外の失敗（除外の通信など）。null で消す */
  | { k: 'error'; text: string | null };

export type FlowEffect =
  /** この手で判定する。`line` は答えた手までの手順。詰将棋なら判定のためのエンジンも用意する（prd/13 §5.5） */
  | {
      k: 'answer';
      move: string;
      line: string[];
      practice: boolean;
      prepareEngine: boolean;
    }
  /** 答えを見る（確定した手順で） */
  | { k: 'giveUp'; line: string[]; practice: boolean }
  /** 記録した判定を「この回」に数える（prd/13 §7.6） */
  | { k: 'record'; verdict: Verdict }
  /** 不正解の後の手順の再生を送る */
  | { k: 'replay'; action: NavAction };

export interface FlowStep {
  state: DrillFlow;
  effects: FlowEffect[];
}

/** 出題局面 + 確定した手順からセッションを作る。🔒 出題の盤は「ルールどおり」（`lib/study.ts`。prd/13 §7.1） */
export function solveSession(
  setup: FlowSetup,
  line: readonly string[],
): StudySession {
  return applyStudyMoves(setup.start, [...line], 'rules');
}

export function createFlow(
  setup: FlowSetup,
  error: string | null = null,
): DrillFlow {
  return {
    line: [],
    session: solveSession(setup, []),
    reveal: null,
    judging: false,
    miss: null,
    recorded: null,
    confirmGiveUp: false,
    ungradableAt: null,
    error,
  };
}

/**
 * 確定前の 1 手（盤で動かしたが、まだ判定が済んでいない手）。判定中・成 / 不成を選んでいる間と、エンジンの準備を待つ間にだけある
 */
export function pendingMove(f: DrillFlow): string | null {
  return f.session.steps.length > f.line.length + 1
    ? lastMove(f.session)
    : null;
}

/** 練習か（記録済みなら以後は数えない） */
const practiceOf = (f: DrillFlow) => f.recorded !== null;

/** 確定した手順まで盤を戻す（間違えた手・確定前の手を捨てる） */
const resetTo = (
  f: DrillFlow,
  setup: FlowSetup,
  line: string[],
): DrillFlow => ({
  ...f,
  line,
  session: solveSession(setup, line),
  miss: null,
  error: null,
  ungradableAt: null,
  confirmGiveUp: false,
});

/** この手で判定を始める */
const startAnswer = (
  f: DrillFlow,
  setup: FlowSetup,
  move: string,
  session: StudySession,
): FlowStep => ({
  state: {
    ...f,
    session,
    judging: true,
    error: null,
    ungradableAt: null,
    miss: null,
    confirmGiveUp: false,
  },
  effects: [
    {
      k: 'answer',
      move,
      line: [...f.line, move],
      practice: practiceOf(f),
      prepareEngine: setup.kind === 'mate',
    },
  ],
});

/** 記録（1 問 1 回）。練習なら数えない */
const record = (
  f: DrillFlow,
  verdict: Verdict,
): { recorded: Verdict | null; effects: FlowEffect[] } =>
  practiceOf(f)
    ? { recorded: f.recorded, effects: [] }
    : { recorded: verdict, effects: [{ k: 'record', verdict }] };

export function stepFlow(
  f: DrillFlow,
  ev: FlowEvent,
  setup: FlowSetup,
  ctx: Pick<ShellContext, 'baseCan'>,
): FlowStep {
  const same: FlowStep = { state: f, effects: [] };
  const choosing = isChoosingPromotion(f.session);
  const shellCtx: ShellContext = { replayPv: [], baseCan: ctx.baseCan };

  /** 殻に渡す。判定の依頼は判定の開始に、手送りは手順の再生の依頼に */
  const toShell = (from: DrillFlow, shellEv: ShellEvent): FlowStep => {
    const step = stepShell(
      createShell(from.session, NO_KEYS),
      shellEv,
      shellCtx,
      SOLVE_POLICY,
    );
    let next: FlowStep = {
      state:
        step.state.session === from.session
          ? from
          : { ...from, session: step.state.session },
      effects: [],
    };
    for (const effect of step.effects) {
      if (effect.k === 'submit')
        next = startAnswer(next.state, setup, effect.move, effect.session);
      else if (effect.k === 'base')
        next = {
          ...next,
          effects: [...next.effects, { k: 'replay', action: effect.action }],
        };
    }
    return next;
  };

  switch (ev.k) {
    case 'board': {
      const b = ev.ev;
      // 盤と駒台は判定中は受け付けない。成 / 不成・手送りは殻が決める（判定中は選択待ちが無く、再生する手順も無い）
      if ((b.k === 'square' || b.k === 'hand' || b.k === 'tray') && f.judging)
        return same;
      // 🔒 **エンジンの準備を待って盤に残っている手は、盤を叩いたら捨てる**（指し直す。自動の判定し直しも止まる）。
      // 選択待ちの手は殻が取り消しに振り替えるので捨てない
      if (
        (b.k === 'square' || b.k === 'hand') &&
        !choosing &&
        pendingMove(f) !== null
      ) {
        return toShell(
          {
            ...f,
            session: solveSession(setup, f.line),
            ungradableAt: null,
            error: null,
          },
          b,
        );
      }
      return toShell(f, b);
    }
    case 'answered': {
      const o = ev.outcome;
      switch (o.kind) {
        case 'fail':
          // 判定できなかった。**その手は盤から戻す**。ただしエンジンの準備を待つときだけ盤に残し、準備ができたら判定し直す
          return {
            state: {
              ...f,
              judging: false,
              error: o.text,
              ungradableAt: o.waitEngineFrom,
              session:
                o.waitEngineFrom !== null
                  ? f.session
                  : solveSession(setup, f.line),
            },
            effects: [],
          };
        case 'continue': {
          // 詰みの指し継ぎ。受方の応手まで進めて次の手を待つ（prd/13 §5.2）
          const line = [...f.line, ev.move, o.reply];
          return {
            state: {
              ...f,
              judging: false,
              line,
              session: solveSession(setup, line),
            },
            effects: [],
          };
        }
        case 'miss': {
          // 詰将棋で間違えた。**その手を取り消して同じ局面で考え直す**（prd/13 §5.2）。記録は最初の間違いの 1 回
          const r = record(f, 'wrong');
          const solving = currentState(solveSession(setup, f.line));
          return {
            state: {
              ...f,
              judging: false,
              recorded: r.recorded,
              miss: {
                reason: o.reason,
                line: missLine(solving, ev.move, o.refutation),
              },
              session: solveSession(setup, f.line),
            },
            effects: r.effects,
          };
        }
        case 'done': {
          const r = record(f, o.result.verdict);
          return {
            state: {
              ...f,
              judging: false,
              recorded: r.recorded,
              reveal: {
                ...o.result,
                practice: practiceOf(f),
                recorded: r.recorded,
                played: [...f.line, ev.move],
              },
            },
            effects: r.effects,
          };
        }
      }
    }
    case 'giveUpAsk':
      // 成 / 不成の選択待ちなら、まずその手の取り消し（ほかの操作と同じ振り替え。決定・2026-12-10）
      if (choosing) return toShell(f, { k: 'cancelChoice' });
      return { state: { ...f, confirmGiveUp: true }, effects: [] };
    case 'giveUpCancel':
      return { state: { ...f, confirmGiveUp: false }, effects: [] };
    case 'giveUp':
      // 確定した手順で諦める（成 / 不成を選んでいる手は捨てる。エンジン待ちで残した手は送らず、済んだら盤からも消す）
      return {
        state: {
          ...f,
          confirmGiveUp: false,
          judging: true,
          error: null,
          session: choosing ? solveSession(setup, f.line) : f.session,
        },
        effects: [{ k: 'giveUp', line: f.line, practice: practiceOf(f) }],
      };
    case 'gaveUp': {
      const o = ev.outcome;
      if (o.kind === 'error')
        return { state: { ...f, judging: false, error: o.text }, effects: [] };
      const r = record(f, o.result.verdict);
      return {
        state: {
          ...f,
          judging: false,
          recorded: r.recorded,
          session: solveSession(setup, f.line),
          miss: null,
          // エンジン準備待ちで残していた手は捨てた。待ちの印も消す
          ungradableAt: null,
          reveal: {
            ...o.result,
            practice: practiceOf(f),
            recorded: r.recorded,
            played: f.line,
          },
        },
        effects: r.effects,
      };
    }
    case 'restart':
      // 最初から（出題局面へ）。解答後も押せる——以後は練習（記録しない）
      return { state: { ...resetTo(f, setup, []), reveal: null }, effects: [] };
    case 'undoTurn': {
      // 1 手戻す（詰将棋。受方の応手と自分の手の 2 手ぶん）
      // 戻せる手順があるときだけ押せる
      return {
        state: resetTo(f, setup, lineAfterUndoTurn(f.line)!),
        effects: [],
      };
    }
    case 'engine': {
      // エンジンの同意・ダウンロード・やり直しが済んだら、盤に残した手で判定し直す（prd/13 §7.1・2026-10-29）
      // 画面は待っている間（`ungradableAt` があり、残した手が盤にある間）だけ流す。答えを見るの判定中は流れてきても待つ
      if (f.judging || !retriesAfterEngineReady(f.ungradableAt!, ev.phase))
        return same;
      return startAnswer(f, setup, pendingMove(f)!, f.session);
    }
    case 'error':
      return { state: { ...f, error: ev.text }, effects: [] };
  }
}
