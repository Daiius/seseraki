/*
 * この oracle は、棋譜詳細・出題の盤が共有する検討セッション（`lib/study.ts`）が、盤や駒台を叩く・戻す・進める・
 * 成 / 不成を選ぶといった操作の列のどの時点でも約束を守ることを受け持つ。約束は、各操作の後のセッションと、
 * そこから読める値（手順・今の位置・選択・採点の対象・成りの選択待ち）で確かめる。
 *
 * ```ts
 * tapSquare(tapSquare(自由編集, '2h'), '5a')        // → 何も起きない: 玉は 2 枚のまま（5a は後手玉）
 * lastMoveGradeTarget(先手番で後手の歩 3c3d の後)    // → null: 手番側の手でない段は採点しない
 * lastMoveGradeTarget(toggleTurn → 後手の歩 3c3d)   // → 3c3d を、手番を入れ替えた後の局面から採点する
 * undo → 別の手                                     // → 戻したぶんは捨てられ、手順は一本道のまま
 * cancelPromotion(任意成りの選択待ち)                // → 指す前のセッション（選択は解く）
 * ```
 *
 * 先手番で後手の歩を 1 つ突いた盤で「評価する」を押すと、直前の手は採点されるか。されない。盤は先手番のままで、
 * その段は後手の手ではなく配置の調整である。主の評価は盤の手番（先手）で読むが、採点は「手番側が指した手」を
 * 1 つ前の局面の最善と比べるものなので、調整の段に付けると比較そのものが成り立たない。
 *
 * 動く部品は 3 つ。手順（局面の列。各コマは手・調整・編集のどれかで、手と調整は盤上の USI を持つ）と今の位置、
 * 選択（盤のマスか駒台の駒。行き先を叩くまで持つ）、成りの選択待ち（不成の形で仮に指した手と、指す前のセッション）。
 * モードは 2 つで、`free`（棋譜詳細・解答後の出題）は合法性を問わない編集、`rules`（解く前の出題）は手番側の
 * 指せる手だけを受け付ける。
 *
 * 駒は失われない。自由編集のどの操作の後も、玉は 2 枚とも盤にあり、盤と両方の駒台を合わせた駒の数は起点と同じ。
 * 玉のいるマスは移動・打つ手の行き先にならず、叩いても局面は変わらず選択が解ける（prd/12 §3.2「駒の総数は元から
 * 変えられない」。Decision by Daiius (GitHub Daiius), 2026-12-10: 玉の上へは動かせない）。
 *
 * 採点はルールどおりの手だけ。今の位置のコマが、手番側の駒による手で、行き先が `shared` の
 * `moveDestinations` / `dropDestinations` の中にあり、成る手なら `canPromoteMove` が成れると言い、その手を
 * 1 つ前のコマの局面に `applyMove` で適用した結果と一致するときだけ、`lastMoveGradeTarget` はその手と
 * 1 つ前のコマの局面を返す。それ以外（調整・編集・起点・打った駒を成らせたコマ）は null（`StudyStep.faithful` の
 * JSDoc、レビュー OCL-753E7A28「基点は cursor の 1 つ手前」。Decision by Daiius (GitHub Daiius), 2026-12-10:
 * 採点は手番側のルールどおりの手だけ。調整した局面でも主の評価は行う）。
 *
 * 手順は一本道。戻す・進める・最初へ・最後へは手順を変えずに位置だけを動かし、端より外へは行かない。戻した先で
 * 局面を変えると、その先は捨てられる。一度検討を始めたら「棋譜に戻る」（`resetStudy`）まで検討中のまま
 * （prd/12 §3.1・§3.2、`isStudying` の JSDoc）。効かない操作はコマを積まず、どの操作も渡したセッションを
 * 書き換えない（`study.ts` 冒頭の 🔒、`push` の JSDoc）。
 *
 * ルールどおりのモードでは、選べるのは手番側の駒と手番側の持ち駒だけ、行き先は `moveDestinations` /
 * `dropDestinations` の中だけで、外を叩いても何も起きない。盤の駒を選んでいる間に駒台を叩くと持ち駒の選択に
 * 切り替わる（`study.ts` 冒頭の「モード」、prd/13 §7.1）。
 *
 * 自由編集の選択は 2 段。選択が無ければ、叩いた盤の駒・持ち駒を選ぶ（空きマスは何も起きない）。盤の駒を選んでいる
 * ときは、同じマスで選択を解き、駒台（受け皿）でその駒をその側の持ち駒にする（玉なら選択を解くだけ）。持ち駒を
 * 選んでいるときは、同じ持ち駒で選択を解き、別の持ち駒（相手の駒台の駒でも）で選び直す（`study.ts` 冒頭の表、
 * `tapHand` の JSDoc、prd/12 §3.1・§3.2）。局面を変える操作の後と、戻す・進めるの後は、選択は残らない。
 *
 * 成り方。盤上の手を指した直後、成らなければいけない手は黙って成り、任意成りは選択待ちになる。選択待ちを取り消すと、
 * 指す前のセッション（選択は解く）に戻り、成 / 不成を選ぶとその形で確定する。指し直し（`togglePromotion`）は
 * 直前のコマを差し替え、ルールどおりのモードでは成れる手だけ（prd/13 §7.1、prd/12 §3.2）。
 *
 * model は、操作の列を 1 つずつ畳む手順で、各コマを手・調整・編集に分けて持つ。盤の規則（駒の移動・打つ・
 * 成れるか・指せるマス）は `shared` の関数を使う。PRD がその出所を `shared` と定めていて、`shared` の
 * 約束はこの oracle の外にある。driver は画面と同じ呼び方（盤のタップは `resolvePromotion(s, tapSquare(s, sq))`、
 * 選択待ちの間はどこを触っても取り消し）で本物の関数を呼び、各操作の後の読み出しを記録する。check は law ごとに、
 * その law が語る値だけを model と比べる。
 *
 * 叩き方は主に画面が描くものに限る。駒台には持っている駒だけが並び、受け皿は自由編集で盤の駒（玉以外）を選んで
 * いる間だけ出る。1 割ほどは API で、持っていない駒種や出ていない受け皿も叩く。選択が無いときにそれを叩いても
 * 何も起きない（`tapHand` の JSDoc）が、持ち駒を選んでいる間に叩いたときの選択は決まっていない。
 *
 * 範囲外。ルールどおりのモードの `toggleTurn` は画面から呼べないので生成しない。持ち駒を選んだまま反対側の受け皿へ
 * 移す「持ち駒の受け渡し」は未実装（prd/12 §6 の後続候補）。咎め筋の確定・評価の送り先・手送りの振り分け（`boardNav.oracle.test.ts`）は
 * 別の約束で、ここでは見ない。
 * 自分の手の直後に相手の駒を「調整のつもり」で動かすと相手の手として扱われるが、それが望ましいかは決まっていない。
 */
import fc from 'fast-check';
import { differs, oracleProperty, pass, type Observation, type Verdict } from '@tanstack/oracles';
import {
  applyMove,
  canPromote,
  canPromoteMove,
  createInitialState,
  dropDestinations,
  dropFromHand,
  handCount,
  moveDestinations,
  movePiece,
  moveToHand,
  mustPromoteMove,
  parseSfen,
  pieceAt,
  positionSfen,
  setPromoted,
  toggleSideToMove,
  unpromoted,
  type BoardState,
  type HandPieceKind,
  type Side,
  type SquareRef,
} from 'shared';
import * as study from '../study';
import { STUDY_RULES as R } from '../boardShell';

// --- 起点 ---
//
// 初期局面、駒台に駒がある中盤、成りの境目を作りやすい詰将棋のような局面の 3 つ。

const START_SFENS = [
  positionSfen(createInitialState()),
  // 7g7f 3c3d 8h2b+ 3a2b B*4e B*6e（両者が角を持ち合い、盤上の角が敵陣に届く）
  positionSfen(
    ['7g7f', '3c3d', '8h2b+', '3a2b', 'B*4e', 'B*6e'].reduce(
      (s, m) => applyMove(s, m),
      createInitialState(),
    ),
  ),
  // 9b の歩（成らなければいけない）・5d の銀（任意成り）・2g の後手の歩・駒台の桂と金
  '4k4/P8/9/4S4/9/9/7p1/9/4K4 b NGp 1',
] as const;

const HAND_KINDS = ['P', 'L', 'N', 'S', 'G', 'B', 'R'] as const;

// --- 操作の文法 ---

type Pick = 'any' | 'mine' | 'theirs' | 'dest' | 'king';

type Op =
  | { k: 'tap'; pick: Pick; n: number }
  | { k: 'hand'; who: 'mover' | 'other'; piece: number; raw: boolean }
  | { k: 'undo' | 'redo' | 'undoAll' | 'redoAll' | 'toggleTurn' | 'togglePromotion' | 'reset' | 'cancel' }
  | { k: 'choose'; promote: boolean }
  /** 読み筋（手番側から交互に `len` 手。`n` で手を選ぶ）の先頭 `depth` 手を確定する */
  | { k: 'replay'; n: number; len: number; depth: number }
  | { k: 'clear' };

interface History {
  start: number;
  mode: study.StudyMode;
  ops: Op[];
}

const opArb: fc.Arbitrary<Op> = fc.oneof(
  {
    weight: 10,
    arbitrary: fc.record({
      k: fc.constant('tap' as const),
      pick: fc.constantFrom<Pick>('any', 'mine', 'theirs', 'dest', 'dest', 'king'),
      n: fc.nat(80),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      k: fc.constant('hand' as const),
      who: fc.constantFrom<'mover' | 'other'>('mover', 'other'),
      piece: fc.nat(7),
      // 1 割ほどは画面を通さず API で叩く（持っていない駒種・出ていない受け皿も）
      raw: fc.oneof({ weight: 9, arbitrary: fc.constant(false) }, { weight: 1, arbitrary: fc.constant(true) }),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      k: fc.constantFrom(
        'undo' as const,
        'redo' as const,
        'undoAll' as const,
        'redoAll' as const,
        'toggleTurn' as const,
        'togglePromotion' as const,
        'reset' as const,
        'cancel' as const,
      ),
    }),
  },
  { weight: 2, arbitrary: fc.record({ k: fc.constant('choose' as const), promote: fc.boolean() }) },
  {
    weight: 2,
    arbitrary: fc.record({ k: fc.constant('replay' as const), n: fc.nat(30), len: fc.nat(3), depth: fc.nat(4) }),
  },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('clear' as const) }) },
);

const historyArb: fc.Arbitrary<History> = fc.record({
  start: fc.nat(START_SFENS.length - 1),
  mode: fc.constantFrom<study.StudyMode>('free', 'rules'),
  ops: fc.array(opArb, { maxLength: 30 }),
});

// --- 計画（具体的な操作） ---

type Action =
  | { k: 'tap'; square: SquareRef }
  | { k: 'hand'; side: Side; piece: HandPieceKind | null }
  | { k: 'undo' | 'redo' | 'undoAll' | 'redoAll' | 'toggleTurn' | 'togglePromotion' | 'reset' | 'cancel' }
  | { k: 'choose'; promote: boolean }
  | { k: 'replay'; pv: string[]; depth: number }
  | { k: 'clear' };

interface Plan {
  start: BoardState;
  mode: study.StudyMode;
  actions: Action[];
}

// --- model ---
//
// 手順の各コマは、起点・手（手番側の駒の移動・打つ）・調整（手番でない側の駒の移動・打つ）・編集（駒台へ移す・
// 手番の入れ替え）のどれか。手と調整は盤上の USI を持つ（`StudyStep.move`）。

type Kind = 'origin' | 'move' | 'adjust' | 'edit';

interface MStep {
  state: BoardState;
  move: string | null;
  kind: Kind;
}

type MSel = { kind: 'square'; square: SquareRef } | { kind: 'hand'; side: Side; piece: HandPieceKind };

interface MSession {
  mode: study.StudyMode;
  steps: MStep[];
  cursor: number;
  sel: MSel | null;
  /** 成りの選択待ちなら、指す前のセッション */
  choosing: MSession | null;
}

const fresh = (mode: study.StudyMode, base: BoardState): MSession => ({
  mode,
  steps: [{ state: base, move: null, kind: 'origin' }],
  cursor: 0,
  sel: null,
  choosing: null,
});

const cur = (m: MSession): BoardState => m.steps[m.cursor].state;
const same = (a: SquareRef, b: SquareRef) => a.row === b.row && a.col === b.col;
const usiSq = ({ row, col }: SquareRef) => `${9 - col}${String.fromCharCode(97 + row)}`;
const sqOf = (usi: string): SquareRef => ({ row: usi.charCodeAt(1) - 97, col: 9 - Number(usi[0]) });
const isKingAt = (s: BoardState, q: SquareRef) => pieceAt(s, q)?.kind === 'K';
const hasPromotedForm = (s: BoardState, q: SquareRef) => {
  const p = pieceAt(s, q);
  return p !== null && unpromoted(p.kind) !== p.kind;
};

/** 行き先の候補（`rules` が受け付けるマス）。`shared` の規則そのもの */
const destinations = (s: BoardState, sel: MSel): SquareRef[] =>
  sel.kind === 'square' ? moveDestinations(s, sel.square) : dropDestinations(s, sel.side, sel.piece);

/** 新しいコマを積む。今の位置より先は捨てる（一本道） */
const push = (m: MSession, step: MStep): MSession => {
  const steps = [...m.steps.slice(0, m.cursor + 1), step];
  return { ...m, steps, cursor: steps.length - 1, sel: null };
};

/**
 * 手番側の駒で動かしたら手番を渡す（手）、手番でない側なら手番はそのまま（調整）。
 * 盤上の移動と打つ手に共通
 */
const played = (m: MSession, after: BoardState, mover: Side, move: string): MSession => {
  const before = cur(m);
  const isMove = mover === before.sideToMove;
  return push(m, { state: isMove ? toggleSideToMove(after) : after, move, kind: isMove ? 'move' : 'adjust' });
};

/** 直前のコマを成 / 不成で指し直した形（指し直せなければ null） */
const retried = (m: MSession): MStep | null => {
  if (m.cursor < 1) return null;
  const last = m.steps[m.cursor];
  const prev = m.steps[m.cursor - 1].state;
  if (last.move === null) return null;
  if (m.mode === 'rules' && !canPromoteMove(prev, last.move)) return null;
  const drop = /^([PLNSGBR])\*([1-9][a-i])$/.exec(last.move);
  if (drop) {
    const to = sqOf(drop[2]);
    const next = setPromoted(last.state, to, !hasPromotedForm(last.state, to));
    return next === last.state ? null : { ...last, state: next };
  }
  const promoted = last.move.endsWith('+');
  const from = sqOf(last.move.slice(0, 2));
  const to = sqOf(last.move.slice(2, 4));
  const piece = pieceAt(prev, from);
  if (!piece) return null;
  if (!promoted && (!canPromote(piece.kind) || unpromoted(piece.kind) !== piece.kind)) return null;
  const moved = movePiece(prev, from, to, { promote: !promoted });
  const move = `${usiSq(from)}${usiSq(to)}${promoted ? '' : '+'}`;
  return {
    state: piece.side === prev.sideToMove ? toggleSideToMove(moved) : moved,
    move,
    kind: last.kind,
  };
};

const togglePromotion = (m: MSession): MSession => {
  const step = retried(m);
  if (!step) return m;
  const steps = [...m.steps.slice(0, m.cursor), step];
  return { ...m, steps, cursor: steps.length - 1, sel: null };
};

const lastPromoted = (m: MSession): boolean => {
  const move = m.steps[m.cursor].move;
  if (!move) return false;
  const drop = /^[PLNSGBR]\*([1-9][a-i])$/.exec(move);
  return drop ? hasPromotedForm(cur(m), sqOf(drop[1])) : move.endsWith('+');
};

/** 盤上の手を指した直後の成り方: 成らなければいけない手は成らせ、任意成りは選択待ち */
const settlePromotion = (before: MSession, next: MSession): MSession => {
  if (next.cursor !== before.cursor + 1 || next.steps[next.cursor].move === null) return next;
  const prev = next.steps[next.cursor - 1].state;
  const move = next.steps[next.cursor].move!;
  if (!canPromoteMove(prev, move)) return next;
  if (mustPromoteMove(prev, move)) return lastPromoted(next) ? next : togglePromotion(next);
  return { ...next, choosing: before };
};

/** 盤のマスを叩いた（選択待ちでないとき） */
const tapSquare = (m: MSession, q: SquareRef, tags: Set<string>): MSession => {
  const s = cur(m);
  const sel = m.sel;
  if (m.mode === 'rules') {
    if (sel === null) return pieceAt(s, q)?.side === s.sideToMove ? { ...m, sel: { kind: 'square', square: q } } : m;
    if (!(sel.kind === 'square' && same(sel.square, q)) && !destinations(s, sel).some((d) => same(d, q))) return m;
  }
  if (sel === null) return pieceAt(s, q) ? { ...m, sel: { kind: 'square', square: q } } : m;
  if (sel.kind === 'square' && same(sel.square, q)) {
    if (m.mode === 'rules') tags.add('rules-deselect');
    return { ...m, sel: null };
  }
  // 駒は失われない: 自由編集では玉のいるマスは行き先にならない
  if (m.mode === 'free' && isKingAt(s, q)) {
    tags.add('king-target');
    return { ...m, sel: null };
  }
  if (sel.kind === 'square') {
    const piece = pieceAt(s, sel.square);
    if (!piece) return { ...m, sel: null };
    const after = movePiece(s, sel.square, q);
    if (after === s) return { ...m, sel: null };
    return played(m, after, piece.side, `${usiSq(sel.square)}${usiSq(q)}`);
  }
  const after = dropFromHand(s, sel.side, sel.piece, q);
  if (after === s) return { ...m, sel: null };
  return played(m, after, sel.side, `${sel.piece}*${usiSq(q)}`);
};

/** 駒台を叩いた（`piece` が null は受け皿） */
const tapHand = (m: MSession, side: Side, piece: HandPieceKind | null, tags: Set<string>): MSession => {
  const s = cur(m);
  const sel = m.sel;
  if (m.mode === 'rules') {
    if (side !== s.sideToMove || piece === null || handCount(s, side, piece) <= 0) {
      if (side === s.sideToMove) tags.add('empty-hand-tapped');
      return m;
    }
    if (sel?.kind === 'hand' && sel.side === side && sel.piece === piece) {
      tags.add('rules-deselect');
      return { ...m, sel: null };
    }
    if (sel?.kind === 'square') tags.add('rules-hand-switch');
    return { ...m, sel: { kind: 'hand', side, piece } };
  }
  if (sel === null) {
    if (piece === null || handCount(s, side, piece) <= 0) tags.add('empty-hand-tapped');
    return piece !== null && handCount(s, side, piece) > 0 ? { ...m, sel: { kind: 'hand', side, piece } } : m;
  }
  if (sel.kind === 'square') {
    // 玉は駒台へ移せない（`canPutSelectionOnHand`）
    if (isKingAt(s, sel.square)) return { ...m, sel: null };
    tags.add('put-on-tray');
    return push(m, { state: moveToHand(s, sel.square, side), move: null, kind: 'edit' });
  }
  if (sel.side === side && sel.piece === piece) {
    tags.add('hand-released');
    return { ...m, sel: null };
  }
  if (piece !== null && handCount(s, side, piece) > 0) {
    tags.add('hand-reselected');
    return { ...m, sel: { kind: 'hand', side, piece } };
  }
  // 持ち駒の選択中に、持っていない駒種・受け皿を叩いた（画面からは届かない。決まっていない）
  tags.add('hand-undecided');
  return { ...m, sel: null };
};

const stepModel = (m: MSession, a: Action, tags: Set<string>): MSession => {
  switch (a.k) {
    case 'tap':
      return settlePromotion(m, tapSquare(m, a.square, tags));
    case 'hand':
      return tapHand(m, a.side, a.piece, tags);
    case 'undo':
      return { ...m, cursor: Math.max(0, m.cursor - 1), sel: null };
    case 'redo':
      return { ...m, cursor: Math.min(m.steps.length - 1, m.cursor + 1), sel: null };
    case 'undoAll':
      return { ...m, cursor: 0, sel: null };
    case 'redoAll':
      return { ...m, cursor: m.steps.length - 1, sel: null };
    case 'toggleTurn':
      return push(m, { state: toggleSideToMove(cur(m)), move: null, kind: 'edit' });
    case 'togglePromotion':
      if (m.cursor >= 1 && m.steps[m.cursor].move !== null && retried(m) === null) tags.add('retry-refused');
      return togglePromotion(m);
    case 'reset':
      return fresh(m.mode, m.steps[0].state);
    case 'choose': {
      if (m.choosing === null) return m;
      const decided = lastPromoted(m) === a.promote ? m : togglePromotion(m);
      return { ...decided, choosing: null };
    }
    case 'cancel':
      if (m.choosing === null) return m;
      tags.add('choice-cancelled');
      return { ...m.choosing, sel: null };
    case 'clear':
      if (m.sel !== null) tags.add('selection-cleared');
      return { ...m, sel: null };
    case 'replay': {
      // 読み筋の手は 1 手 1 段で積む（手番側の手。局面は `applyMove` の結果そのもの）。積まなければ何も変えない
      const n = Math.min(a.depth, a.pv.length);
      if (n <= 0) {
        tags.add('replay-nothing');
        return m;
      }
      tags.add('replay-committed');
      let next: MSession = m;
      for (const move of a.pv.slice(0, n)) {
        const steps = [...next.steps.slice(0, next.cursor + 1), { state: applyMove(cur(next), move), move, kind: 'move' as const }];
        next = { ...next, steps, cursor: steps.length - 1 };
      }
      return { ...next, sel: null };
    }
  }
};

/** 採点はルールどおりの手だけ: 手番側の駒による手で、指せるマスへ、成れるなら成り、適用結果と一致する */
const gradable = (prev: BoardState, step: MStep): boolean => {
  if (step.kind !== 'move' || step.move === null) return false;
  const move = step.move;
  const drop = /^([PLNSGBR])\*([1-9][a-i])$/.exec(move);
  const to = sqOf(drop ? drop[2] : move.slice(2, 4));
  const dests = drop
    ? dropDestinations(prev, prev.sideToMove, drop[1] as HandPieceKind)
    : moveDestinations(prev, sqOf(move.slice(0, 2)));
  if (!dests.some((d) => same(d, to))) return false;
  if (move.endsWith('+') && !canPromoteMove(prev, move)) return false;
  let applied: string;
  try {
    applied = positionSfen(applyMove(prev, move));
  } catch {
    return false;
  }
  return applied === positionSfen(step.state);
};

const countPieces = (s: BoardState) => {
  let total = 0;
  let kings = 0;
  for (const row of s.board)
    for (const p of row)
      if (p) {
        total++;
        if (p.kind === 'K') kings++;
      }
  for (const side of ['sente', 'gote'] as const) for (const k of HAND_KINDS) total += handCount(s, side, k);
  return { total, kings };
};

/** 各操作の後に読める値（driver の記録と同じ形） */
interface View {
  sfens: string[];
  moves: (string | null)[];
  cursor: number;
  sel: MSel | null;
  choosing: boolean;
  studying: boolean;
  canUndo: boolean;
  canRedo: boolean;
  canToggle: boolean;
  promoted: boolean;
  grade: { move: string; base: string } | null;
  pieces: { total: number; kings: number };
  /** 受け皿を出すか（`canPutSelectionOnHand`） */
  trayShown: boolean;
  /** 盤に塗る行き先（`selectionDestinations`）。選択が無ければ null */
  dests: string[] | null;
  /** 直前の手の成り方（`promotionNeedOf`）。起点・編集の段は none */
  need: 'none' | 'choose' | 'must';
  /** 今の位置のコマの盤上の手（直前手の強調） */
  last: string | null;
}

const destKeys = (list: SquareRef[] | null) => (list === null ? null : list.map(usiSq).sort());

const viewOf = (m: MSession): View => {
  const step = m.steps[m.cursor];
  const prev = m.cursor >= 1 ? m.steps[m.cursor - 1].state : null;
  return {
    sfens: m.steps.map((s) => positionSfen(s.state)),
    moves: m.steps.map((s) => s.move),
    cursor: m.cursor,
    sel: m.sel,
    choosing: m.choosing !== null,
    studying: m.steps.length > 1,
    canUndo: m.cursor > 0,
    canRedo: m.cursor < m.steps.length - 1,
    canToggle: retried(m) !== null,
    promoted: lastPromoted(m),
    grade: prev !== null && gradable(prev, step) ? { move: step.move!, base: positionSfen(prev) } : null,
    pieces: countPieces(cur(m)),
    trayShown: m.mode === 'free' && m.sel?.kind === 'square' && !isKingAt(cur(m), m.sel.square),
    dests: m.sel === null ? null : destKeys(destinations(cur(m), m.sel)),
    need:
      prev === null || step.move === null || !canPromoteMove(prev, step.move)
        ? 'none'
        : mustPromoteMove(prev, step.move)
          ? 'must'
          : 'choose',
    last: step.move,
  };
};

interface Expected {
  start: View;
  /** 操作ごとの予測と、その操作で入った状態 */
  after: Array<{ view: View; tags: string[]; noop: boolean }>;
}

const model = (plan: Plan): Expected => {
  let m = fresh(plan.mode, plan.start);
  const start = viewOf(m);
  const after: Expected['after'] = [];
  let prevView = start;
  for (const a of plan.actions) {
    const tags = new Set<string>();
    const next = stepModel(m, a, tags);
    if (next.steps !== m.steps && next.cursor === m.cursor + 1 && m.cursor < m.steps.length - 1)
      tags.add('redo-dropped');
    if ((a.k === 'undo' || a.k === 'undoAll') && m.cursor === 0) tags.add('undo-at-origin');
    if (a.k === 'tap' && next.choosing !== null && m.choosing === null) tags.add('choice-offered');
    if ((a.k === 'redo' || a.k === 'redoAll') && next.cursor > m.cursor) tags.add('redone');
    if (a.k === 'choose' && m.choosing !== null) tags.add('choice-made');
    if (a.k === 'tap' && next.cursor === m.cursor + 1 && next.steps[next.cursor].move?.endsWith('+'))
      tags.add('must-promote');
    if (next.steps[next.cursor].kind === 'adjust' && next !== m) tags.add('adjust-last');
    if (next.steps[next.cursor].move?.includes('*') && lastPromoted(next)) tags.add('drop-promoted');
    const view = viewOf(next);
    if (view.grade !== null && next.cursor >= 2 && next.steps[next.cursor - 1].kind === 'edit') tags.add('graded-after-edit');
    const noop =
      JSON.stringify([view.sfens, view.moves, view.cursor]) ===
      JSON.stringify([prevView.sfens, prevView.moves, prevView.cursor]);
    after.push({ view, tags: [...tags], noop });
    prevView = view;
    m = next;
  }
  return { start, after };
};

// --- 計画の解決 ---
//
// 叩くマスは「手番側の n 番目の駒」「選択の n 番目の行き先」「玉のマス」のように、その時点の局面から決める。
// 局面は model を畳んで得る（計画は model と driver の両方に同じ具体的な操作を渡す）。
// 選択待ちの間は、画面と同じく何を触っても取り消しになる。

const squaresWhere = (s: BoardState, f: (q: SquareRef) => boolean): SquareRef[] => {
  const out: SquareRef[] = [];
  for (let row = 0; row < 9; row++) for (let col = 0; col < 9; col++) if (f({ row, col })) out.push({ row, col });
  return out;
};

const pickSquare = (m: MSession, pick: Pick, n: number): SquareRef => {
  const s = cur(m);
  const any = { row: Math.floor(n / 9) % 9, col: n % 9 };
  const choose = (list: SquareRef[]) => (list.length === 0 ? any : list[n % list.length]);
  switch (pick) {
    case 'any':
      return any;
    case 'mine':
      return choose(squaresWhere(s, (q) => pieceAt(s, q)?.side === s.sideToMove));
    case 'theirs':
      return choose(squaresWhere(s, (q) => { const p = pieceAt(s, q); return p !== null && p.side !== s.sideToMove; }));
    case 'dest':
      return m.sel === null ? any : choose(destinations(s, m.sel));
    case 'king':
      return choose(squaresWhere(s, (q) => isKingAt(s, q)));
  }
};

/**
 * 画面が描くものだけを叩く（`StudyBoard` / `BoardGrid`）: 駒台には持っている駒だけが並び、受け皿は自由編集で
 * 盤の駒（玉以外）を選んでいる間だけ出る（`canPutSelectionOnHand`）。どちらも叩けないときは ◀ に読み替える
 */
const handAction = (m: MSession, op: Extract<Op, { k: 'hand' }>): Action => {
  const s = cur(m);
  const side: Side = op.who === 'mover' ? s.sideToMove : s.sideToMove === 'sente' ? 'gote' : 'sente';
  if (op.raw) return { k: 'hand', side, piece: op.piece === 7 ? null : HAND_KINDS[op.piece] };
  const owned = HAND_KINDS.filter((k) => handCount(s, side, k) > 0);
  const trayShown = m.mode === 'free' && m.sel?.kind === 'square' && !isKingAt(s, m.sel.square);
  if (op.piece === 7 && trayShown) return { k: 'hand', side, piece: null };
  if (owned.length > 0) {
    const wanted = HAND_KINDS[op.piece % HAND_KINDS.length];
    return { k: 'hand', side, piece: owned.includes(wanted) ? wanted : owned[op.piece % owned.length] };
  }
  return trayShown ? { k: 'hand', side, piece: null } : { k: 'undo' };
};

/** 手番側から交互に `len` 手の読み筋（`shared` の指せるマスから。玉を取る手・適用できない手は除く。成らなければいけない手は成る） */
const pvOf = (start: BoardState, n: number, len: number): string[] => {
  const pv: string[] = [];
  let s = start;
  for (let i = 0; i < len; i++) {
    const moves: string[] = [];
    for (const q of squaresWhere(s, (q) => pieceAt(s, q)?.side === s.sideToMove))
      for (const d of moveDestinations(s, q)) if (!isKingAt(s, d)) moves.push(`${usiSq(q)}${usiSq(d)}`);
    for (const k of HAND_KINDS)
      if (handCount(s, s.sideToMove, k) > 0) for (const d of dropDestinations(s, s.sideToMove, k)) moves.push(`${k}*${usiSq(d)}`);
    if (moves.length === 0) break;
    const raw = moves[(n + i) % moves.length];
    const move = mustPromoteMove(s, raw) ? `${raw}+` : raw;
    pv.push(move);
    s = applyMove(s, move);
  }
  return pv;
};

const resolve = (h: History): Plan => {
  const start = parseSfen(START_SFENS[h.start])!;
  let m = fresh(h.mode, start);
  const actions: Action[] = [];
  for (const op of h.ops) {
    let a: Action;
    if (m.choosing !== null && op.k !== 'choose') a = { k: 'cancel' };
    else if (op.k === 'tap') a = { k: 'tap', square: pickSquare(m, op.pick, op.n) };
    else if (op.k === 'hand') a = handAction(m, op);
    else if (op.k === 'replay') a = { k: 'replay', pv: pvOf(cur(m), op.n, op.len), depth: op.depth };
    else if (op.k === 'toggleTurn' && h.mode === 'rules') a = { k: 'redo' };
    else a = op;
    actions.push(a);
    m = stepModel(m, a, new Set());
  }
  return { start, mode: h.mode, actions };
};

// --- driver ---
//
// 画面と同じ呼び方で本物の関数を呼ぶ。各操作の後に、セッションから読める値と、渡したセッションが
// 書き換えられていないかを記録する。

const observeSession = (s: study.StudySession): View => {
  const grade = study.lastMoveGradeTarget(s);
  const sel = s.selection;
  return {
    sfens: s.steps.map((x) => positionSfen(x.state)),
    moves: s.steps.map((x) => x.move),
    cursor: R.cursor(s),
    sel: sel === null ? null : sel.kind === 'square' ? { kind: 'square', square: { ...sel.square } } : { ...sel },
    choosing: R.choosing(s),
    studying: R.studying(s),
    canUndo: R.canUndo(s),
    canRedo: R.canRedo(s),
    canToggle: study.canTogglePromotion(s),
    promoted: study.isLastMovePromoted(s),
    grade: grade === null ? null : { move: grade.move, base: grade.target.sfen },
    pieces: countPieces(R.position(s) as BoardState),
    trayShown: R.canPutOnHand(s),
    dests: destKeys(study.selectionDestinations(s)),
    need: study.promotionNeedOf(s),
    last: R.lastMove(s),
  };
};

const apply = (s: study.StudySession, a: Action): study.StudySession => {
  switch (a.k) {
    case 'tap':
      return R.tapSquare(s, a.square);
    case 'hand':
      return R.tapHand(s, a.side, a.piece ?? undefined);
    case 'undo':
      return R.undo(s);
    case 'redo':
      return R.redo(s);
    case 'undoAll':
      return R.undoAll(s);
    case 'redoAll':
      return R.redoAll(s);
    case 'toggleTurn':
      return R.toggleTurn(s);
    case 'togglePromotion':
      return R.togglePromotion(s);
    case 'reset':
      return R.reset(s);
    case 'choose':
      return R.choosePromotion(s, a.promote);
    case 'cancel':
      return R.cancelPromotion(s);
    case 'replay':
      return R.commitReplay(s, a.pv, a.depth);
    case 'clear':
      return R.clearSelection(s);
  }
};

const driver = (plan: Plan, observe: (checkpoint: string, value: unknown) => void) => {
  try {
    let s = study.createStudySession(plan.start, plan.mode);
    observe('start', observeSession(s));
    // セッションが無いとき（出題の盤の読み込み前）は塗らない
    observe('no session', destKeys(study.selectionDestinations(null)));
    plan.actions.forEach((a, i) => {
      const frozen = JSON.stringify(s);
      const next = apply(s, a);
      observe(`op ${i}`, { view: observeSession(next), inputUnchanged: JSON.stringify(s) === frozen });
      s = next;
    });
  } catch (e) {
    observe('error', String(e));
  }
};

// --- check ---

const LAW_PIECES = 'pieces are never lost in free editing';
const LAW_GRADE = 'only a rule-following move of the side to move is graded';
const LAW_LINE = 'the history is a single line';
const LAW_NOOP = 'an operation that changes nothing adds nothing, and no input is mutated';
const LAW_RULES = 'the rules mode accepts only the side to move and its destinations';
const LAW_PROMOTION = 'promotion is forced, offered, cancelled and retried as documented';
const LAW_SELECTION = 'free editing selects in two taps';

type OpObs = { view: View; inputUnchanged: boolean };

const opObs = (observations: ReadonlyArray<Observation>, i: number) =>
  observations.find((o) => o.checkpoint === `op ${i}`)?.value as OpObs | undefined;

const noError = (observations: ReadonlyArray<Observation>, law: string) =>
  differs('error', law, observations.find((o) => o.checkpoint === 'error')?.value ?? null, null, 'production threw');

/** 各操作の後の値のうち、law が語る部分を model と比べる */
const compare =
  (law: string, pickOf: (v: View, plan: Plan, tags: string[]) => unknown, when: (plan: Plan) => boolean = () => true) =>
  (plan: Plan, observations: ReadonlyArray<Observation>, expected: Expected): Verdict => {
    const thrown = noError(observations, law);
    if (thrown) return thrown;
    if (!when(plan)) return pass;
    for (const [i, e] of expected.after.entries()) {
      const o = opObs(observations, i);
      const verdict = differs(
        `op ${i}`,
        law,
        o === undefined ? undefined : pickOf(o.view, plan, e.tags),
        pickOf(e.view, plan, e.tags),
        `after ${JSON.stringify(plan.actions[i])}`,
      );
      if (verdict) return verdict;
    }
    return pass;
  };

const checkPieces = compare(
  LAW_PIECES,
  (v, _plan, tags) => ({ pieces: v.pieces, current: tags.includes('king-target') ? v.sfens[v.cursor] : null }),
  (plan) => plan.mode === 'free',
);

const checkGrade = compare(LAW_GRADE, (v) => v.grade);

const checkLine = compare(LAW_LINE, (v) => ({
  sfens: v.sfens,
  moves: v.moves,
  cursor: v.cursor,
  last: v.last,
  studying: v.studying,
  canUndo: v.canUndo,
  canRedo: v.canRedo,
}));

const checkNoop = (plan: Plan, observations: ReadonlyArray<Observation>, expected: Expected): Verdict => {
  const thrown = noError(observations, LAW_NOOP);
  if (thrown) return thrown;
  let prev = observations.find((o) => o.checkpoint === 'start')?.value as View | undefined;
  for (const [i, e] of expected.after.entries()) {
    const o = opObs(observations, i);
    const verdict =
      differs(`op ${i}`, LAW_NOOP, o?.inputUnchanged, true, 'the input session was mutated') ??
      (e.noop
        ? differs(
            `op ${i}`,
            LAW_NOOP,
            o === undefined ? undefined : [o.view.sfens, o.view.moves, o.view.cursor],
            prev === undefined ? undefined : [prev.sfens, prev.moves, prev.cursor],
            `history changed by ${JSON.stringify(plan.actions[i])}`,
          )
        : null);
    if (verdict) return verdict;
    prev = o?.view;
  }
  return pass;
};

const checkRulesCore = compare(
  LAW_RULES,
  (v) => ({ sel: v.sel, dests: v.dests, sfens: v.sfens, moves: v.moves }),
  (plan) => plan.mode === 'rules',
);

const checkPromotion = compare(LAW_PROMOTION, (v, _plan, tags) => ({
  choosing: v.choosing,
  canToggle: v.canToggle,
  promoted: v.promoted,
  need: v.need,
  history: tags.some((t) => t === 'choice-cancelled' || t === 'must-promote' || t === 'choice-offered')
    ? [v.sfens, v.moves, v.cursor, v.sel]
    : null,
}));

const checkSelection = compare(
  LAW_SELECTION,
  (v, _plan, tags) => ({ sel: tags.includes('hand-undecided') ? null : v.sel, trayShown: v.trayShown }),
  (plan) => plan.mode === 'free',
);

const checkRules = (plan: Plan, observations: ReadonlyArray<Observation>, expected: Expected): Verdict =>
  differs(
    'no session',
    LAW_RULES,
    observations.find((o) => o.checkpoint === 'no session')?.value,
    null,
    'destinations without a session',
  ) ?? checkRulesCore(plan, observations, expected);

// --- reach ---

const STATES = [
  'king-target',
  'adjust-last',
  'graded-after-edit',
  'redo-dropped',
  'undo-at-origin',
  'choice-offered',
  'choice-cancelled',
  'must-promote',
  'drop-promoted',
  'rules-hand-switch',
  'rules-deselect',
  'redone',
  'choice-made',
  'hand-reselected',
  'hand-released',
  'put-on-tray',
  'empty-hand-tapped',
  'retry-refused',
  'replay-committed',
  'replay-nothing',
  'selection-cleared',
];

const reached = (_plan: Plan, _trace: ReadonlyArray<Observation>, expected: Expected) =>
  new Set(expected.after.flatMap((a) => a.tags));

// --- 作った履歴 ---
//
// 起点 0 は初期局面、1 は駒台に角がある中盤、2 は成りの境目を作る局面（START_SFENS）。
// 叩くマスは `n`（0〜80）で決まる。'any' は n を row*9+col に読む。

const at = (usi: string) => {
  const { row, col } = sqOf(usi);
  return row * 9 + col;
};
const tapAny = (usi: string): Op => ({ k: 'tap', pick: 'any', n: at(usi) });

const constructed: Array<{ name: string; enters: string[]; build: (h: History) => History }> = [
  {
    name: 'free: a rook is moved onto the enemy king',
    enters: ['king-target'],
    build: (h): History => ({ ...h, start: 0, mode: 'free', ops: [tapAny('2h'), tapAny('5a')] }),
  },
  {
    name: 'free: an enemy pawn is adjusted on the side to move',
    enters: ['adjust-last'],
    build: (h): History => ({ ...h, start: 0, mode: 'free', ops: [tapAny('3c'), tapAny('3d')] }),
  },
  {
    name: 'free: the turn is passed and the enemy pawn is played',
    enters: ['graded-after-edit'],
    build: (h): History => ({
      ...h,
      start: 0,
      mode: 'free',
      ops: [{ k: 'toggleTurn' }, tapAny('3c'), tapAny('3d')],
    }),
  },
  {
    name: 'free: undo, then another move drops the redo',
    enters: ['redo-dropped', 'undo-at-origin'],
    build: (h): History => ({
      ...h,
      start: 0,
      mode: 'free',
      ops: [tapAny('7g'), tapAny('7f'), { k: 'undo' }, { k: 'undo' }, tapAny('2g'), tapAny('2f')],
    }),
  },
  {
    name: 'rules: the silver steps into the zone and the choice is cancelled',
    enters: ['choice-offered', 'choice-cancelled'],
    build: (h): History => ({
      ...h,
      start: 2,
      mode: 'rules',
      ops: [tapAny('5d'), tapAny('5c'), { k: 'cancel' }],
    }),
  },
  {
    name: 'rules: the pawn on the second rank must promote',
    enters: ['must-promote'],
    build: (h): History => ({ ...h, start: 2, mode: 'rules', ops: [tapAny('9b'), tapAny('9a')] }),
  },
  {
    name: 'free: a dropped knight is promoted',
    enters: ['drop-promoted'],
    build: (h): History => ({
      ...h,
      start: 2,
      mode: 'free',
      ops: [{ k: 'hand', who: 'mover', piece: 2, raw: false }, tapAny('5e'), { k: 'togglePromotion' }],
    }),
  },
  {
    name: 'rules: a hand piece is tapped while a board piece is selected',
    enters: ['rules-hand-switch'],
    build: (h): History => ({
      ...h,
      start: 2,
      mode: 'rules',
      ops: [tapAny('5d'), { k: 'hand', who: 'mover', piece: 4, raw: false }],
    }),
  },
];

constructed.push(
  {
    name: 'free: an empty hand kind is tapped with nothing selected',
    enters: ['empty-hand-tapped'],
    build: (h): History => ({
      ...h,
      start: 0,
      mode: 'free',
      ops: [{ k: 'hand', who: 'mover', piece: 6, raw: true }],
    }),
  },
  {
    name: 'rules: an empty hand kind is tapped by the side to move',
    enters: ['empty-hand-tapped'],
    build: (h): History => ({
      ...h,
      start: 2,
      mode: 'rules',
      ops: [{ k: 'hand', who: 'mover', piece: 6, raw: true }],
    }),
  },
  {
    name: 'free: a promoted silver moves again and cannot be retried',
    enters: ['retry-refused'],
    build: (h): History => ({
      ...h,
      start: 2,
      mode: 'free',
      ops: [tapAny('5d'), tapAny('5c'), { k: 'choose', promote: true }, tapAny('5c'), tapAny('4b'), { k: 'togglePromotion' }],
    }),
  },
  {
    name: 'free: undo to the origin, then redo and redo to the end',
    enters: ['redone'],
    build: (h): History => ({
      ...h,
      start: 0,
      mode: 'free',
      ops: [tapAny('7g'), tapAny('7f'), tapAny('3c'), tapAny('3d'), { k: 'undoAll' }, { k: 'redo' }, { k: 'redoAll' }],
    }),
  },
  {
    name: 'rules: the silver steps into the zone and promotes',
    enters: ['choice-offered', 'choice-made'],
    build: (h): History => ({
      ...h,
      start: 2,
      mode: 'rules',
      ops: [tapAny('5d'), tapAny('5c'), { k: 'choose', promote: true }],
    }),
  },
  {
    name: 'rules: a board piece and a hand piece are each tapped twice',
    enters: ['rules-deselect'],
    build: (h): History => ({
      ...h,
      start: 2,
      mode: 'rules',
      ops: [
        tapAny('5d'),
        tapAny('5d'),
        { k: 'hand', who: 'mover', piece: 4, raw: false },
        { k: 'hand', who: 'mover', piece: 4, raw: false },
      ],
    }),
  },
  {
    name: 'free: hand pieces are selected, switched and released',
    enters: ['hand-reselected', 'hand-released'],
    build: (h): History => ({
      ...h,
      start: 2,
      mode: 'free',
      ops: [
        { k: 'hand', who: 'mover', piece: 4, raw: false },
        { k: 'hand', who: 'other', piece: 0, raw: false },
        { k: 'hand', who: 'other', piece: 0, raw: false },
      ],
    }),
  },
  {
    name: 'free: a board piece is put on the enemy tray',
    enters: ['put-on-tray'],
    build: (h): History => ({
      ...h,
      start: 0,
      mode: 'free',
      ops: [tapAny('7g'), { k: 'hand', who: 'other', piece: 7, raw: false }],
    }),
  },
);

constructed.push({
  name: 'free: a line is committed after undo, and a selection is cleared',
  enters: ['replay-committed', 'replay-nothing', 'redo-dropped', 'selection-cleared'],
  build: (h): History => ({
    ...h,
    start: 0,
    mode: 'free',
    ops: [
      { k: 'replay', n: 0, len: 3, depth: 2 },
      { k: 'undo' },
      { k: 'replay', n: 5, len: 2, depth: 1 },
      { k: 'replay', n: 0, len: 2, depth: 0 },
      { k: 'replay', n: 0, len: 0, depth: 3 },
      tapAny('7g'),
      { k: 'clear' },
    ],
  }),
});

const histories = {
  arbitrary: historyArb,
  states: STATES,
  // 持ち駒の選択中に API で持っていない駒種・受け皿を叩いた（決まっていない。数えるだけ）
  measured: ['hand-undecided'],
  runs: 100,
  fixedSeeds: [20261210],
  constructed,
};

/** ある操作の後の値を書き換える。calibration の「わざと間違えた答え」に使う */
const corruptOp =
  (i: number, change: (v: View) => View) => (trace: ReadonlyArray<Observation>) =>
    trace.map((o) =>
      o.checkpoint === `op ${i}` ? { ...o, value: { ...(o.value as OpObs), view: change((o.value as OpObs).view) } } : o,
    );

oracleProperty({
  id: 'study-pieces-kept',
  owns: [
    'src/lib/study.ts#createStudySession',
    'src/lib/study.ts#commitReplay',
    'src/lib/study.ts#clearSelection',
    'src/lib/boardShell.ts#STUDY_RULES',
    'src/lib/study.ts#tapSquare',
    'src/lib/study.ts#tapHand',
    'src/lib/study.ts#undo',
    'src/lib/study.ts#redo',
    'src/lib/study.ts#undoAll',
    'src/lib/study.ts#redoAll',
    'src/lib/study.ts#toggleTurn',
    'src/lib/study.ts#togglePromotion',
    'src/lib/study.ts#resetStudy',
    'src/lib/study.ts#resolvePromotion',
    'src/lib/study.ts#promotionNeedOf',
    'src/lib/study.ts#choosePromotion',
    'src/lib/study.ts#cancelPromotion',
    'src/lib/study.ts#lastMoveGradeTarget',
    'src/lib/study.ts#canTogglePromotion',
    'src/lib/study.ts#isLastMovePromoted',
    'src/lib/study.ts#isChoosingPromotion',
    'src/lib/study.ts#isStudying',
    'src/lib/study.ts#canUndo',
    'src/lib/study.ts#canRedo',
  ],
  law: {
    statement:
      '自由編集のどの操作の後も、玉は 2 枚とも盤にあり、盤と両方の駒台を合わせた駒の数は起点と同じ。玉のいるマスは移動・打つ手の行き先にならず、叩いても局面は変わらない。',
    authority:
      'prd/12 §3.2「駒の総数は元から変えられない」、`canPutSelectionOnHand` の JSDoc（OCL-3528F9AD）。Decision by Daiius (GitHub Daiius), 2026-12-10: 玉の上へは動かせない',
    limits: 'ルールどおりのモードは対象外（指せるマスは shared の規則で決まる）。',
  },
  histories,
  resolve,
  model,
  reached,
  driver,
  check: checkPieces,
  calibrations: [
    {
      name: 'the enemy king disappears',
      law: LAW_PIECES,
      history: { constructed: 'free: a rook is moved onto the enemy king' },
      corrupt: corruptOp(1, (v) => ({ ...v, pieces: { total: v.pieces.total - 1, kings: 1 } })),
    },
  ],
});

oracleProperty({
  id: 'study-grade-only-rule-moves',
  owns: [
    'src/lib/study.ts#createStudySession',
    'src/lib/study.ts#commitReplay',
    'src/lib/study.ts#clearSelection',
    'src/lib/boardShell.ts#STUDY_RULES',
    'src/lib/study.ts#tapSquare',
    'src/lib/study.ts#tapHand',
    'src/lib/study.ts#undo',
    'src/lib/study.ts#redo',
    'src/lib/study.ts#undoAll',
    'src/lib/study.ts#redoAll',
    'src/lib/study.ts#toggleTurn',
    'src/lib/study.ts#togglePromotion',
    'src/lib/study.ts#resetStudy',
    'src/lib/study.ts#resolvePromotion',
    'src/lib/study.ts#promotionNeedOf',
    'src/lib/study.ts#choosePromotion',
    'src/lib/study.ts#cancelPromotion',
    'src/lib/study.ts#lastMoveGradeTarget',
    'src/lib/study.ts#canTogglePromotion',
    'src/lib/study.ts#isLastMovePromoted',
    'src/lib/study.ts#isChoosingPromotion',
    'src/lib/study.ts#isStudying',
    'src/lib/study.ts#canUndo',
    'src/lib/study.ts#canRedo',
  ],
  law: {
    statement:
      'どの操作列の後も、今の位置のコマが手番側の駒による手で、行き先が指せるマス、成る手なら成れる手で、1 つ前のコマの局面に適用した結果と一致するときだけ、lastMoveGradeTarget はその手と 1 つ前のコマの局面を返す。それ以外は null。',
    authority:
      '`StudyStep.faithful` の JSDoc、OCL-753E7A28（基点は cursor の 1 つ手前）。Decision by Daiius (GitHub Daiius), 2026-12-10: 採点は手番側のルールどおりの手だけ。調整した局面でも主の評価は行う',
    limits: '主の評価（positionEvalTarget）は見ない。指せるマス・成れるかは shared の規則を正とする。',
  },
  histories,
  resolve,
  model,
  reached,
  driver,
  check: checkGrade,
  calibrations: [
    {
      name: 'an adjustment of the enemy pawn is graded',
      law: LAW_GRADE,
      history: { constructed: 'free: an enemy pawn is adjusted on the side to move' },
      corrupt: corruptOp(1, (v) => ({ ...v, grade: { move: '3c3d', base: v.sfens[0] } })),
    },
  ],
});

oracleProperty({
  id: 'study-single-line',
  owns: [
    'src/lib/study.ts#createStudySession',
    'src/lib/study.ts#commitReplay',
    'src/lib/study.ts#clearSelection',
    'src/lib/boardShell.ts#STUDY_RULES',
    'src/lib/study.ts#tapSquare',
    'src/lib/study.ts#tapHand',
    'src/lib/study.ts#undo',
    'src/lib/study.ts#redo',
    'src/lib/study.ts#undoAll',
    'src/lib/study.ts#redoAll',
    'src/lib/study.ts#toggleTurn',
    'src/lib/study.ts#togglePromotion',
    'src/lib/study.ts#resetStudy',
    'src/lib/study.ts#resolvePromotion',
    'src/lib/study.ts#promotionNeedOf',
    'src/lib/study.ts#choosePromotion',
    'src/lib/study.ts#cancelPromotion',
    'src/lib/study.ts#lastMoveGradeTarget',
    'src/lib/study.ts#canTogglePromotion',
    'src/lib/study.ts#isLastMovePromoted',
    'src/lib/study.ts#isChoosingPromotion',
    'src/lib/study.ts#isStudying',
    'src/lib/study.ts#canUndo',
    'src/lib/study.ts#canRedo',
  ],
  law: {
    statement:
      'どの操作列についても、戻す・進める・最初へ・最後へは手順を変えずに位置だけを動かし、端より外へは行かない。戻した先で局面を変えると、その先は捨てられる。一度検討を始めたら resetStudy まで検討中のまま。',
    authority: 'prd/12 §3.1・§3.2、`isStudying` と `push` の JSDoc',
    limits: '分岐の木は持たない（prd/12 §6 の後続候補）。',
  },
  histories,
  resolve,
  model,
  reached,
  driver,
  check: checkLine,
  calibrations: [
    {
      name: 'the redo part survives a new move',
      law: LAW_LINE,
      history: { constructed: 'free: undo, then another move drops the redo' },
      corrupt: corruptOp(5, (v) => ({ ...v, sfens: [...v.sfens, v.sfens[0]], moves: [...v.moves, '7g7f'], canRedo: true })),
    },
  ],
});

oracleProperty({
  id: 'study-noop-and-immutable',
  owns: [
    'src/lib/study.ts#createStudySession',
    'src/lib/study.ts#commitReplay',
    'src/lib/study.ts#clearSelection',
    'src/lib/boardShell.ts#STUDY_RULES',
    'src/lib/study.ts#tapSquare',
    'src/lib/study.ts#tapHand',
    'src/lib/study.ts#undo',
    'src/lib/study.ts#redo',
    'src/lib/study.ts#undoAll',
    'src/lib/study.ts#redoAll',
    'src/lib/study.ts#toggleTurn',
    'src/lib/study.ts#togglePromotion',
    'src/lib/study.ts#resetStudy',
    'src/lib/study.ts#resolvePromotion',
    'src/lib/study.ts#promotionNeedOf',
    'src/lib/study.ts#choosePromotion',
    'src/lib/study.ts#cancelPromotion',
    'src/lib/study.ts#lastMoveGradeTarget',
    'src/lib/study.ts#canTogglePromotion',
    'src/lib/study.ts#isLastMovePromoted',
    'src/lib/study.ts#isChoosingPromotion',
    'src/lib/study.ts#isStudying',
    'src/lib/study.ts#canUndo',
    'src/lib/study.ts#canRedo',
  ],
  law: {
    statement:
      'どの操作列についても、局面を変えない操作は手順と位置を変えず、どの操作も渡したセッションを書き換えない。',
    authority: '`study.ts` 冒頭の 🔒「BoardState は不変。各操作は新しい StudySession を返し、元は書き換えない」、`push` の JSDoc',
    limits: '選択だけの変化は手順の変化に数えない。',
  },
  histories,
  resolve,
  model,
  reached,
  driver,
  check: checkNoop,
  calibrations: [
    {
      name: 'undo at the origin adds a step',
      law: LAW_NOOP,
      history: { constructed: 'free: undo, then another move drops the redo' },
      corrupt: corruptOp(3, (v) => ({ ...v, sfens: [...v.sfens, v.sfens[0]], moves: [...v.moves, null] })),
    },
  ],
});

oracleProperty({
  id: 'study-rules-mode',
  owns: [
    'src/lib/study.ts#createStudySession',
    'src/lib/study.ts#commitReplay',
    'src/lib/study.ts#clearSelection',
    'src/lib/boardShell.ts#STUDY_RULES',
    'src/lib/study.ts#tapSquare',
    'src/lib/study.ts#tapHand',
    'src/lib/study.ts#undo',
    'src/lib/study.ts#redo',
    'src/lib/study.ts#undoAll',
    'src/lib/study.ts#redoAll',
    'src/lib/study.ts#toggleTurn',
    'src/lib/study.ts#togglePromotion',
    'src/lib/study.ts#resetStudy',
    'src/lib/study.ts#resolvePromotion',
    'src/lib/study.ts#promotionNeedOf',
    'src/lib/study.ts#choosePromotion',
    'src/lib/study.ts#cancelPromotion',
    'src/lib/study.ts#lastMoveGradeTarget',
    'src/lib/study.ts#canTogglePromotion',
    'src/lib/study.ts#isLastMovePromoted',
    'src/lib/study.ts#isChoosingPromotion',
    'src/lib/study.ts#isStudying',
    'src/lib/study.ts#canUndo',
    'src/lib/study.ts#canRedo',
  ],
  law: {
    statement:
      'ルールどおりのモードのどの操作列についても、選べるのは手番側の駒と手番側の持ち駒だけ、行き先（盤に塗るマス）は moveDestinations / dropDestinations の中だけで、外を叩いても何も起きない。盤の駒を選んでいる間に駒台を叩くと持ち駒の選択に切り替わる。',
    authority: '`study.ts` 冒頭の「モード」（2026-10-19 決定）、prd/13 §7.1',
    limits: 'toggleTurn は出題の画面から呼べないので生成しない。合法手生成器ではない（王手放置は見ない。prd/13 §3）。',
  },
  histories,
  resolve,
  model,
  reached,
  driver,
  check: checkRules,
  calibrations: [
    {
      name: 'the board piece stays selected after tapping a hand piece',
      law: LAW_RULES,
      history: { constructed: 'rules: a hand piece is tapped while a board piece is selected' },
      corrupt: corruptOp(1, (v) => ({ ...v, sel: { kind: 'square', square: sqOf('5d') } })),
    },
  ],
});

oracleProperty({
  id: 'study-promotion',
  owns: [
    'src/lib/study.ts#createStudySession',
    'src/lib/study.ts#commitReplay',
    'src/lib/study.ts#clearSelection',
    'src/lib/boardShell.ts#STUDY_RULES',
    'src/lib/study.ts#tapSquare',
    'src/lib/study.ts#tapHand',
    'src/lib/study.ts#undo',
    'src/lib/study.ts#redo',
    'src/lib/study.ts#undoAll',
    'src/lib/study.ts#redoAll',
    'src/lib/study.ts#toggleTurn',
    'src/lib/study.ts#togglePromotion',
    'src/lib/study.ts#resetStudy',
    'src/lib/study.ts#resolvePromotion',
    'src/lib/study.ts#promotionNeedOf',
    'src/lib/study.ts#choosePromotion',
    'src/lib/study.ts#cancelPromotion',
    'src/lib/study.ts#lastMoveGradeTarget',
    'src/lib/study.ts#canTogglePromotion',
    'src/lib/study.ts#isLastMovePromoted',
    'src/lib/study.ts#isChoosingPromotion',
    'src/lib/study.ts#isStudying',
    'src/lib/study.ts#canUndo',
    'src/lib/study.ts#canRedo',
  ],
  law: {
    statement:
      'どの操作列についても、盤上の手を指した直後、成らなければいけない手は成った形で積まれ、任意成りは選択待ちになる。取り消すと指す前のセッション（選択は解く）に戻り、成 / 不成を選ぶとその形で確定する。指し直しは直前のコマを差し替え、ルールどおりのモードでは成れる手だけ。',
    authority: 'prd/13 §7.1、prd/12 §3.2（2026-10-30）、`resolvePromotion` / `togglePromotion` の JSDoc',
    limits: '選択待ちの間は choose / cancel だけを呼ぶ（`StudySession.promotionChoice` の 🔒）。盤の上の選択肢の表示（promotionChoiceOf）は見ない。',
  },
  histories,
  resolve,
  model,
  reached,
  driver,
  check: checkPromotion,
  calibrations: [
    {
      name: 'the forced promotion is offered as a choice',
      law: LAW_PROMOTION,
      history: { constructed: 'rules: the pawn on the second rank must promote' },
      corrupt: corruptOp(1, (v) => ({ ...v, choosing: true })),
    },
  ],
});

oracleProperty({
  id: 'study-free-selection',
  owns: [
    'src/lib/study.ts#createStudySession',
    'src/lib/study.ts#commitReplay',
    'src/lib/study.ts#clearSelection',
    'src/lib/boardShell.ts#STUDY_RULES',
    'src/lib/study.ts#tapSquare',
    'src/lib/study.ts#tapHand',
    'src/lib/study.ts#undo',
    'src/lib/study.ts#redo',
    'src/lib/study.ts#undoAll',
    'src/lib/study.ts#redoAll',
    'src/lib/study.ts#toggleTurn',
    'src/lib/study.ts#togglePromotion',
    'src/lib/study.ts#resetStudy',
    'src/lib/study.ts#resolvePromotion',
    'src/lib/study.ts#promotionNeedOf',
    'src/lib/study.ts#choosePromotion',
    'src/lib/study.ts#cancelPromotion',
    'src/lib/study.ts#lastMoveGradeTarget',
    'src/lib/study.ts#canTogglePromotion',
    'src/lib/study.ts#isLastMovePromoted',
    'src/lib/study.ts#isChoosingPromotion',
    'src/lib/study.ts#isStudying',
    'src/lib/study.ts#canUndo',
    'src/lib/study.ts#canRedo',
  ],
  law: {
    statement:
      '自由編集のどの操作列についても、選択が無ければ叩いた盤の駒・持ち駒を選び（空きマスは何も起きない）、持っていない駒種・受け皿を叩いても何も起きない。盤の駒を選んでいれば同じマスで選択を解き、受け皿でその駒を持ち駒にし（玉なら選択を解くだけ）、受け皿は盤の駒（玉以外）を選んでいる間だけ出る。持ち駒を選んでいれば同じ持ち駒で選択を解き、別の持ち駒で選び直す。局面を変える操作と戻す・進めるの後は選択は残らない。',
    authority:
      '`study.ts` 冒頭の「操作モデル: 選択 → 対象 の 2 段」の表、`tapHand` / `canPutSelectionOnHand` の JSDoc、prd/12 §3.1・§3.2',
    limits:
      '持ち駒を選んでいる間に、持っていない駒種や受け皿を API で叩いたときの選択は決まっていない（画面からは届かない）。持ち駒の受け渡しは未実装（prd/12 §6 の後続候補）。',
  },
  histories,
  resolve,
  model,
  reached,
  driver,
  check: checkSelection,
  calibrations: [
    {
      name: 'tapping the same hand piece keeps it selected',
      law: LAW_SELECTION,
      history: { constructed: 'free: hand pieces are selected, switched and released' },
      corrupt: corruptOp(2, (v) => ({ ...v, sel: { kind: 'hand', side: 'gote', piece: 'P' } })),
    },
  ],
});
