/**
 * 盤の殻: 盤・駒台・成 / 不成の選択・手送り・読み筋の再生・作り直しの状態遷移。描画にも通信にも触れない純粋な部分。
 *
 * 🔒 **盤を出す画面はどれもこれを通す**（棋譜詳細・出題の解く前・出題の解答後）。画面ごとの違いは引数の方針
 * （{@link ShellPolicy}）と、盤の持ち主の手送り（`baseCan`）だけで渡す。画面（`.tsx`）は、ここが返す依頼
 * （{@link ShellEffect}: 持ち主の手送り・評価の取り消し・評価・判定）を実行するだけにする。
 *
 * - 盤そのものの規則（選択・手・undo / redo・成り）は `lib/study.ts`
 * - 手送りの振り分けは `lib/boardNav.ts` の `routeNav`
 * - 検査は `lib/__tests__/boardShell.oracle.test.ts`（画面ごとの方針を変えて回す）
 */
import type { HandPieceKind, Side, SquareRef } from 'shared';
import type { NavAction } from './keyboardNav';
import { routeNav, shouldRecreateStudy, type NavInput, type NavStudyState, type NavVia, type StudyOp } from './boardNav';
import {
  cancelPromotion,
  canPutSelectionOnHand,
  canRedo,
  canUndo,
  choosePromotion,
  clearSelection,
  commitReplay,
  currentState,
  isChoosingPromotion,
  isStudying,
  lastMove,
  redo,
  redoAll,
  resetStudy,
  resolvePromotion,
  tapHand,
  tapSquare,
  togglePromotion,
  toggleTurn,
  undo,
  undoAll,
  type StudySession,
} from './study';

/** 評価結果の読み筋の再生位置（何番目の候補を何手まで） */
export interface ShellReplay {
  candidate: number;
  depth: number;
}

/** 盤の持ち主が今見ている局面の鍵（`StudyBoard` の props。`shouldRecreateStudy`） */
export interface ShellKeys {
  baseKey: string;
  discardKey: string;
}

export interface ShellState {
  session: StudySession;
  /** 読み筋の再生（確定前の見せ方）。null は再生していない */
  replay: ShellReplay | null;
  /** 最後に作り直したときの鍵 */
  seen: ShellKeys;
}

/**
 * 画面ごとの方針。
 *
 * - `onMove`: 手を指し終えたら（成 / 不成も決まったら）どうするか。`study` は手順に積んで続ける（検討盤）、
 *   `submit` は判定を依頼する（出題の解く前。prd/13 §7.1）
 * - `history`: undo / redo の手順を持つか。出題の解く前は持たない（確定した手順は持ち主の `line` が持ち、◀ ▶ は
 *   手順の再生。prd/13 §7.9）
 */
export interface ShellPolicy {
  onMove: 'study' | 'submit';
  history: boolean;
}

export const STUDY_POLICY: ShellPolicy = { onMove: 'study', history: true };
export const SOLVE_POLICY: ShellPolicy = { onMove: 'submit', history: false };

/** 持ち主の局面の鍵を使わない画面（出題の解く前。盤は持ち主が `line` から作り直す） */
export const NO_KEYS: ShellKeys = { baseKey: '', discardKey: '' };

/** その時点の外の事情（殻の state ではないもの） */
export interface ShellContext {
  /** 再生している候補の読み筋（評価が済んでいなければ空） */
  replayPv: readonly string[];
  /** 盤の持ち主の手送りで何かが動くか（棋譜の手送り・手順の再生） */
  baseCan: (action: NavAction, via: NavVia) => boolean;
}

export type ShellEvent =
  | { k: 'square'; square: SquareRef }
  | { k: 'hand'; side: Side; kind: HandPieceKind }
  | { k: 'tray'; side: Side }
  | { k: 'choose'; promote: boolean }
  | { k: 'cancelChoice' }
  | { k: 'nav'; input: NavInput; via: NavVia }
  | { k: 'reset' }
  | { k: 'toggleTurn' }
  | { k: 'togglePromotion' }
  | { k: 'replay'; replay: ShellReplay | null }
  | { k: 'evaluate' };

/** 画面に頼むこと。殻は通信も持ち主の state も触らない */
export type ShellEffect =
  /** 持ち主の手送り（棋譜の本筋・分岐、出題の手順の再生） */
  | { k: 'base'; action: NavAction; via: NavVia }
  /** 局面が変わった。走っている評価要求を捨て、出ている結果を古い扱いにする（`useStudyEval` の `positionChanged`） */
  | { k: 'positionChanged' }
  /** 盤に出ている局面を評価する（`useStudyEval` の `run`） */
  | { k: 'evaluate'; session: StudySession }
  /** この手で答える（出題。`move` は `session` の最後の手） */
  | { k: 'submit'; move: string; session: StudySession };

export interface ShellStep {
  state: ShellState;
  effects: ShellEffect[];
}

/** 作り始め。`initial` は DEV ギャラリーの固定表示用 */
export function createShell(session: StudySession, keys: ShellKeys): ShellState {
  return { session, replay: null, seen: keys };
}

/**
 * 盤の持ち主の局面が変わったか（描画のたびに見る）。作り直すなら新しい state を返す。作り直したら評価も捨てる
 * （画面は `reset` を呼ぶ）。🔴 検討中は `baseKey` の変化では捨てない（`shouldRecreateStudy`。決定・2026-12-10）
 */
export function shellAfterBase(
  s: ShellState,
  keys: ShellKeys,
  policy: ShellPolicy,
  fresh: () => StudySession,
): ShellState | null {
  // 「検討中か」は方針ごと（`shellStudying`。手順を持たない出題の解く前は、手が積まれていても検討中ではない）
  if (!shouldRecreateStudy(s.seen, keys, shellStudying(s, policy))) return null;
  return { session: fresh(), replay: null, seen: keys };
}

/**
 * 盤に出すセッション。読み筋の再生中は、再生位置までの読み筋を手順に積んだ**確定前の見せ方**（prd/12 §3.2・決定 2026-09-01）。
 * 盤・直前手・手番・評価の送り先はすべてここから読む。触れば同じ形で確定するので、見ていた局面と確定する局面がずれない
 */
export function shownOf(s: ShellState, ctx: Pick<ShellContext, 'replayPv'>): StudySession {
  return s.replay !== null ? commitReplay(s.session, ctx.replayPv, s.replay.depth) : s.session;
}

/** 検討中か（盤を動かした後）。出題の解く前は手順を持たないので常に false */
export function shellStudying(s: ShellState, policy: ShellPolicy): boolean {
  return policy.history && isStudying(s.session);
}

/** 手送りの振り分けに渡す今の状態 */
export function shellNavState(s: ShellState, policy: ShellPolicy): NavStudyState {
  const studying = shellStudying(s, policy);
  return {
    studying,
    replaying: s.replay !== null,
    choosing: isChoosingPromotion(s.session),
    canUndo: studying && canUndo(s.session),
    canRedo: studying && canRedo(s.session),
  };
}

/** 盤のボタン（◀ ▶ ≪ ≫）を押せるか */
export function shellCanNav(s: ShellState, policy: ShellPolicy, ctx: Pick<ShellContext, 'baseCan'>, action: NavAction): boolean {
  return routeNav(shellNavState(s, policy), action, (a) => ctx.baseCan(a, 'button')) !== null;
}

/** 駒台の受け皿を出すか（盤の駒・玉以外を選んでいる間だけ。`canPutSelectionOnHand`） */
export function shellTrayShown(s: ShellState, ctx: Pick<ShellContext, 'replayPv'>): boolean {
  return canPutSelectionOnHand(shownOf(s, ctx));
}

const STUDY_OPS: Record<StudyOp, (s: StudySession) => StudySession> = { undo, redo, undoAll, redoAll };

/**
 * 1 つの操作。
 *
 * 🔴 **成 / 不成の選択待ちの間は、選ぶ・「戻る」（`reset`）以外のどの操作もその手の取り消しに振り替える**
 * （prd/12 §3.2・2026-10-30）。選択待ちのセッションへ別の操作を重ねると、不成の形で仮に置いた手が手順に残る。
 * 「戻る」は検討ごと捨てるので、仮の手も一緒に消える。
 */
export function stepShell(s: ShellState, ev: ShellEvent, ctx: ShellContext, policy: ShellPolicy): ShellStep {
  const choosing = isChoosingPromotion(s.session);
  const shown = shownOf(s, ctx);

  /**
   * セッションを進める唯一の口。渡すのは `shown`（再生中なら確定済み）に操作を適用した結果。
   * 🔴 **何も起きなかったら確定もしない**（`next === shown`）——触っただけで手順が伸びないように。
   * 確定したら再生は役目を終える。局面が変わったら評価を古い扱いにする（比べる相手は `session`。
   * 出ている評価は `currentState(session)` に対するもの）
   */
  const edit = (next: StudySession, extra: ShellEffect[] = []): ShellStep => {
    if (next === shown) return { state: s, effects: [] };
    const effects: ShellEffect[] = currentState(next) !== currentState(s.session) ? [{ k: 'positionChanged' }] : [];
    return { state: { ...s, session: next, replay: null }, effects: [...effects, ...extra] };
  };
  const cancel = () => edit(cancelPromotion(s.session));

  /**
   * 指し終えたかもしれない結果。判定の方針なら、指し終えたら（手が 1 つ増え、成 / 不成も決まったら）依頼する。
   * `chosen` は成 / 不成を選んだ（手はすでに積んである）
   */
  const played = (next: StudySession, chosen = false): ShellStep => {
    if (policy.onMove === 'submit' && (chosen || next.cursor > shown.cursor) && !isChoosingPromotion(next)) {
      // 判定に送る画面はルールどおりのモード（駒台へ移す・手番を入れ替える編集が無い）ので、進んだ段は必ず手
      return edit(next, [{ k: 'submit', move: lastMove(next)!, session: next }]);
    }
    return edit(next);
  };

  if (choosing && ev.k !== 'choose' && ev.k !== 'reset' && ev.k !== 'cancelChoice' && ev.k !== 'nav') return cancel();

  switch (ev.k) {
    case 'square':
      return played(resolvePromotion(shown, tapSquare(shown, ev.square)));
    case 'hand':
      return edit(tapHand(shown, ev.side, ev.kind));
    case 'tray':
      return canPutSelectionOnHand(shown) ? edit(tapHand(shown, ev.side)) : { state: s, effects: [] };
    case 'choose':
      return choosing ? played(choosePromotion(s.session, ev.promote), true) : { state: s, effects: [] };
    case 'cancelChoice':
      return choosing ? cancel() : { state: s, effects: [] };
    case 'nav': {
      const route = routeNav(shellNavState(s, policy), ev.input, (a) => ctx.baseCan(a, ev.via));
      if (route === null) return { state: s, effects: [] };
      switch (route.kind) {
        case 'cancelChoice':
          return cancel();
        case 'study':
          return edit(STUDY_OPS[route.op](s.session));
        case 'base':
          return { state: s, effects: [{ k: 'base', action: route.action, via: ev.via }] };
      }
    }
    case 'reset':
      // 確定せずに捨てる（再生していた読み筋も積まない）
      return edit(resetStudy(s.session));
    case 'toggleTurn':
      return edit(toggleTurn(shown));
    case 'togglePromotion':
      return edit(togglePromotion(shown));
    case 'replay':
      // 再生を始めたら選択を落とす（選択は検討局面の座標を指すので、プレビューの別の駒に残る。prd/12 §3.2）
      return {
        state: { ...s, session: ev.replay !== null ? clearSelection(s.session) : s.session, replay: ev.replay },
        effects: [],
      };
    case 'evaluate':
      // 再生中に押したら、そこまでの読み筋を確定してから評価する（prd/12 §3.2・決定 2026-09-01）
      return { state: { ...s, session: shown, replay: null }, effects: [{ k: 'evaluate', session: shown }] };
  }
}
