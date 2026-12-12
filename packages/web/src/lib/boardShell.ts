/**
 * 盤の殻: 盤・駒台・成 / 不成の選択・手送り・読み筋の再生・作り直しの状態遷移。描画にも通信にも触れない純粋な部分。
 *
 * 🔒 **盤を出す画面はどれもこれを通す**（棋譜詳細・出題の解く前・出題の解答後）。画面ごとの違いは引数の方針
 * （{@link ShellPolicy}）と、盤の持ち主の手送り（`baseCan`）だけで渡す。画面（`.tsx`）は、ここが返す依頼
 * （{@link ShellEffect}: 持ち主の手送り・評価の取り消し・評価・判定）を実行するだけにする。
 *
 * - 盤そのものの規則（選択・手・undo / redo・成り）は `lib/study.ts`。🔒 **殻は規則を方針の `rules`（{@link BoardRules}）
 *   越しにだけ呼ぶ**——殻が持つのは組み立て（いつどの規則を呼び、何を画面に頼むか）だけで、規則の中身は知らない。
 *   画面は `lib/study.ts` の規則（{@link STUDY_RULES}）を渡し、殻の oracle はテスト用の単純な盤を渡して組み立てだけを検査する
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

/**
 * 殻が盤に頼む規則。`S` は盤のセッション（画面では `lib/study.ts` の `StudySession`）。
 * どれも渡したセッションを書き換えず、何も起きなければ同じセッション（同じ参照）を返す
 */
export interface BoardRules<S> {
  /** 盤のマスを叩く（叩いた結果の成り方の解決まで。任意成りなら選択待ちになる） */
  tapSquare(s: S, square: SquareRef): S;
  /** 駒台を叩く（`kind` が無ければ受け皿） */
  tapHand(s: S, side: Side, kind?: HandPieceKind): S;
  /** 受け皿を出すか（盤の駒・玉以外を選んでいる） */
  canPutOnHand(s: S): boolean;
  choosing(s: S): boolean;
  choosePromotion(s: S, promote: boolean): S;
  cancelPromotion(s: S): S;
  clearSelection(s: S): S;
  /** 読み筋を `depth` 手まで手順に積む */
  commitReplay(s: S, pv: readonly string[], depth: number): S;
  /** 今の局面（参照で比べる。同じなら局面は変わっていない） */
  position(s: S): unknown;
  /** 今の位置（手順の何番目か） */
  cursor(s: S): number;
  /** 今の位置の手 */
  lastMove(s: S): string | null;
  studying(s: S): boolean;
  canUndo(s: S): boolean;
  canRedo(s: S): boolean;
  undo(s: S): S;
  redo(s: S): S;
  undoAll(s: S): S;
  redoAll(s: S): S;
  reset(s: S): S;
  toggleTurn(s: S): S;
  togglePromotion(s: S): S;
}

/** 画面が渡す規則（`lib/study.ts`） */
export const STUDY_RULES: BoardRules<StudySession> = {
  tapSquare: (s, square) => resolvePromotion(s, tapSquare(s, square)),
  tapHand: (s, side, kind) => tapHand(s, side, kind),
  canPutOnHand: canPutSelectionOnHand,
  choosing: isChoosingPromotion,
  choosePromotion,
  cancelPromotion,
  clearSelection,
  commitReplay,
  position: currentState,
  cursor: (s) => s.cursor,
  lastMove,
  studying: isStudying,
  canUndo,
  canRedo,
  undo,
  redo,
  undoAll,
  redoAll,
  reset: resetStudy,
  toggleTurn,
  togglePromotion,
};

export interface ShellState<S = StudySession> {
  session: S;
  /** 読み筋の再生（確定前の見せ方）。null は再生していない */
  replay: ShellReplay | null;
  /** 最後に作り直したときの鍵。持ち主の局面で作り直さない画面（出題の解く前）は持たない */
  seen?: ShellKeys;
}

/**
 * 画面ごとの方針。
 *
 * - `onMove`: 手を指し終えたら（成 / 不成も決まったら）どうするか。`study` は手順に積んで続ける（検討盤）、
 *   `submit` は判定を依頼する（出題の解く前。prd/13 §7.1）。判定を依頼する画面は undo / redo の手順を持たない
 *   （確定した手順は持ち主の `line` が持ち、◀ ▶ は手順の再生。prd/13 §7.9）
 */
export interface ShellPolicy<S = StudySession> {
  onMove: 'study' | 'submit';
  /** 盤の規則 */
  rules: BoardRules<S>;
}

export const STUDY_POLICY: ShellPolicy = { onMove: 'study', rules: STUDY_RULES };
export const SOLVE_POLICY: ShellPolicy = { onMove: 'submit', rules: STUDY_RULES };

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
export type ShellEffect<S = StudySession> =
  /** 持ち主の手送り（棋譜の本筋・分岐、出題の手順の再生） */
  | { k: 'base'; action: NavAction; via: NavVia }
  /** 局面が変わった。走っている評価要求を捨て、出ている結果を古い扱いにする（`useStudyEval` の `positionChanged`） */
  | { k: 'positionChanged' }
  /** 盤に出ている局面を評価する（`useStudyEval` の `run`） */
  | { k: 'evaluate'; session: S }
  /** この手で答える（出題。`move` は `session` の最後の手） */
  | { k: 'submit'; move: string; session: S };

export interface ShellStep<S = StudySession> {
  state: ShellState<S>;
  effects: ShellEffect<S>[];
}

/**
 * 作り始め。`keys` は持ち主の局面の鍵で、渡したときだけ `shellAfterBase` で作り直せる
 * （出題の解く前は渡さない。盤は持ち主が `line` から作り直す）
 */
export function createShell<S>(session: S, keys?: ShellKeys): ShellState<S> {
  return { session, replay: null, seen: keys };
}

/**
 * 盤の持ち主の局面が変わったか（描画のたびに見る）。作り直すなら新しい state を返す。作り直したら評価も捨てる
 * （画面は `reset` を呼ぶ）。🔴 検討中は `baseKey` の変化では捨てない（`shouldRecreateStudy`。決定・2026-12-10）
 */
export function shellAfterBase<S>(
  s: ShellState<S>,
  keys: ShellKeys,
  policy: ShellPolicy<S>,
  fresh: () => S,
): ShellState<S> | null {
  // 「検討中か」は方針ごと（`shellStudying`。手順を持たない出題の解く前は、手が積まれていても検討中ではない）
  // 鍵を渡して作った殻だけが呼ぶ（`createShell`）
  if (!shouldRecreateStudy(s.seen!, keys, shellStudying(s, policy))) return null;
  return { session: fresh(), replay: null, seen: keys };
}

/**
 * 盤に出すセッション。読み筋の再生中は、再生位置までの読み筋を手順に積んだ**確定前の見せ方**（prd/12 §3.2・決定 2026-09-01）。
 * 盤・直前手・手番・評価の送り先はすべてここから読む。触れば同じ形で確定するので、見ていた局面と確定する局面がずれない
 */
export function shownOf<S>(s: ShellState<S>, policy: ShellPolicy<S>, ctx: Pick<ShellContext, 'replayPv'>): S {
  return s.replay !== null ? policy.rules.commitReplay(s.session, ctx.replayPv, s.replay.depth) : s.session;
}

/** 検討中か（盤を動かした後）。出題の解く前は手順を持たないので常に false */
export function shellStudying<S>(s: ShellState<S>, policy: ShellPolicy<S>): boolean {
  return policy.onMove === 'study' && policy.rules.studying(s.session);
}

/** 手送りの振り分けに渡す今の状態 */
export function shellNavState<S>(s: ShellState<S>, policy: ShellPolicy<S>): NavStudyState {
  const studying = shellStudying(s, policy);
  return {
    studying,
    replaying: s.replay !== null,
    choosing: policy.rules.choosing(s.session),
    canUndo: studying && policy.rules.canUndo(s.session),
    canRedo: studying && policy.rules.canRedo(s.session),
  };
}

/** 盤のボタン（◀ ▶ ≪ ≫）を押せるか */
export function shellCanNav<S>(s: ShellState<S>, policy: ShellPolicy<S>, ctx: Pick<ShellContext, 'baseCan'>, action: NavAction): boolean {
  return routeNav(shellNavState(s, policy), action, (a) => ctx.baseCan(a, 'button')) !== null;
}

/** 駒台の受け皿を出すか（盤の駒・玉以外を選んでいる間だけ。`canPutSelectionOnHand`） */
export function shellTrayShown<S>(s: ShellState<S>, policy: ShellPolicy<S>, ctx: Pick<ShellContext, 'replayPv'>): boolean {
  return policy.rules.canPutOnHand(shownOf(s, policy, ctx));
}

const STUDY_OPS: Record<StudyOp, <S>(r: BoardRules<S>) => (s: S) => S> = {
  undo: (r) => r.undo,
  redo: (r) => r.redo,
  undoAll: (r) => r.undoAll,
  redoAll: (r) => r.redoAll,
};

/**
 * 1 つの操作。
 *
 * 🔴 **成 / 不成の選択待ちの間は、選ぶ・「戻る」（`reset`）以外のどの操作もその手の取り消しに振り替える**
 * （prd/12 §3.2・2026-10-30）。選択待ちのセッションへ別の操作を重ねると、不成の形で仮に置いた手が手順に残る。
 * 「戻る」は検討ごと捨てるので、仮の手も一緒に消える。
 */
export function stepShell<S>(s: ShellState<S>, ev: ShellEvent, ctx: ShellContext, policy: ShellPolicy<S>): ShellStep<S> {
  const r = policy.rules;
  const choosing = r.choosing(s.session);
  const shown = shownOf(s, policy, ctx);

  /**
   * セッションを進める唯一の口。渡すのは `shown`（再生中なら確定済み）に操作を適用した結果。
   * 🔴 **何も起きなかったら確定もしない**（`next === shown`）——触っただけで手順が伸びないように。
   * 確定したら再生は役目を終える。局面が変わったら評価を古い扱いにする（比べる相手は `session`。
   * 出ている評価は `currentState(session)` に対するもの）
   */
  const edit = (next: S, extra: ShellEffect<S>[] = []): ShellStep<S> => {
    if (next === shown) return { state: s, effects: [] };
    const effects: ShellEffect<S>[] = r.position(next) !== r.position(s.session) ? [{ k: 'positionChanged' }] : [];
    return { state: { ...s, session: next, replay: null }, effects: [...effects, ...extra] };
  };
  const cancel = () => edit(r.cancelPromotion(s.session));

  /**
   * 指し終えたかもしれない結果。判定の方針なら、指し終えたら（手が 1 つ増え、成 / 不成も決まったら）依頼する。
   * `chosen` は成 / 不成を選んだ（手はすでに積んである）
   */
  const played = (next: S, chosen = false): ShellStep<S> => {
    if (policy.onMove === 'submit' && (chosen || r.cursor(next) > r.cursor(shown)) && !r.choosing(next)) {
      // 判定に送る画面はルールどおりのモード（駒台へ移す・手番を入れ替える編集が無い）ので、進んだ段は必ず手
      return edit(next, [{ k: 'submit', move: r.lastMove(next)!, session: next }]);
    }
    return edit(next);
  };

  if (choosing && ev.k !== 'choose' && ev.k !== 'reset' && ev.k !== 'cancelChoice' && ev.k !== 'nav') return cancel();

  switch (ev.k) {
    case 'square':
      return played(r.tapSquare(shown, ev.square));
    case 'hand':
      return edit(r.tapHand(shown, ev.side, ev.kind));
    case 'tray':
      return r.canPutOnHand(shown) ? edit(r.tapHand(shown, ev.side)) : { state: s, effects: [] };
    case 'choose':
      return choosing ? played(r.choosePromotion(s.session, ev.promote), true) : { state: s, effects: [] };
    case 'cancelChoice':
      return choosing ? cancel() : { state: s, effects: [] };
    case 'nav': {
      const route = routeNav(shellNavState(s, policy), ev.input, (a) => ctx.baseCan(a, ev.via));
      if (route === null) return { state: s, effects: [] };
      switch (route.kind) {
        case 'cancelChoice':
          return cancel();
        case 'study':
          return edit(STUDY_OPS[route.op](r)(s.session));
        case 'base':
          return { state: s, effects: [{ k: 'base', action: route.action, via: ev.via }] };
      }
    }
    case 'reset':
      // 確定せずに捨てる（再生していた読み筋も積まない）
      return edit(r.reset(s.session));
    case 'toggleTurn':
      return edit(r.toggleTurn(shown));
    case 'togglePromotion':
      return edit(r.togglePromotion(shown));
    case 'replay':
      // 再生を始めたら選択を落とす（選択は検討局面の座標を指すので、プレビューの別の駒に残る。prd/12 §3.2）
      return {
        state: { ...s, session: ev.replay !== null ? r.clearSelection(s.session) : s.session, replay: ev.replay },
        effects: [],
      };
    case 'evaluate':
      // 再生中に押したら、そこまでの読み筋を確定してから評価する（prd/12 §3.2・決定 2026-09-01）
      return { state: { ...s, session: shown, replay: null }, effects: [{ k: 'evaluate', session: shown }] };
  }
}
