import { describe, it, expect } from 'vitest';
import {
  applyMove,
  createInitialState,
  pieceAt,
  positionSfen,
  handCount,
  parseSfen,
} from 'shared';
import {
  applyStudyMoves,
  baseState,
  cancelPromotion,
  choosePromotion,
  clearSelection,
  commitReplay,
  canPutSelectionOnHand,
  canRedo,
  canTogglePromotion,
  canUndo,
  createStudySession,
  currentState,
  historyButtons,
  isChoosingPromotion,
  isLastMovePromoted,
  isStudying,
  shouldRecreateStudy,
  lastMove,
  lastMoveGradeTarget,
  positionEvalTarget,
  promotionChoiceOf,
  promotionNeedOf,
  redo,
  redoAll,
  resetStudy,
  resolvePromotion,
  selectionDestinations,
  squareOfUsi,
  tapHand,
  tapSquare,
  togglePromotion,
  toggleTurn,
  undo,
  undoAll,
  usiDropOf,
  usiMoveOf,
  usiSquare,
  withPromotion,
} from './study';

/**
 * 検討盤のセッション（prd/12 §3）。
 *
 * 🔒 **ここを固定しておけば UI を組み替えても操作の意味が壊れない。**
 * コンポーネント（`.tsx`）は web の vitest の対象外なので、判断はすべてこの層にある。
 */

const initial = createInitialState();
const sq = squareOfUsi;

describe('USI 座標', () => {
  it('盤の添字と USI を往復できる', () => {
    expect(usiSquare({ row: 6, col: 2 })).toBe('7g');
    expect(sq('7g')).toEqual({ row: 6, col: 2 });
    expect(sq('1a')).toEqual({ row: 0, col: 8 });
    expect(usiSquare({ row: 0, col: 8 })).toBe('1a');
  });

  it('指し手・駒打ちの文字列を組み立てる', () => {
    expect(usiMoveOf(sq('7g'), sq('7f'))).toBe('7g7f');
    expect(usiMoveOf(sq('8h'), sq('2b'), true)).toBe('8h2b+');
    expect(usiDropOf('P', sq('5e'))).toBe('P*5e');
  });
});

describe('タップ 2 段', () => {
  it('空きマスを叩いても何も起きない（選択もしない）', () => {
    const s = tapSquare(createStudySession(initial), sq('5e'));
    expect(s.selection).toBeNull();
    expect(isStudying(s)).toBe(false);
  });

  it('駒のあるマスを叩くと選択、同じマスをもう一度叩くと解除', () => {
    const picked = tapSquare(createStudySession(initial), sq('7g'));
    expect(picked.selection).toEqual({ kind: 'square', square: sq('7g') });
    // 🔒 選び直せることが、盤マスが 44px 基準を下回る例外を支えている（prd/12 §3.3）
    expect(tapSquare(picked, sq('7g')).selection).toBeNull();
  });

  it('選択 → 行き先で駒が動き、そこから検討が始まる', () => {
    const s = applyStudyMoves(initial, ['7g7f']);
    expect(isStudying(s)).toBe(true);
    expect(lastMove(s)).toBe('7g7f');
    expect(pieceAt(currentState(s), sq('7g'))).toBeNull();
    expect(pieceAt(currentState(s), sq('7f'))).toEqual({ kind: 'P', side: 'sente' });
  });

  it('選び直せる（別の自分の駒を叩くと選択が移る）', () => {
    let s = tapSquare(createStudySession(initial), sq('7g'));
    s = tapSquare(s, sq('2g'));
    // 2g にも駒があるので「移動」になる。ここは仕様どおり——駒のあるマスへの
    // 移動は「重ねる」操作で、選び直しではない
    expect(isStudying(s)).toBe(true);
    expect(lastMove(s)).toBe('7g2g');
  });

  it('起点の局面は書き換わらない（undo スタックが壊れない）', () => {
    const before = positionSfen(initial);
    const s = applyStudyMoves(initial, ['7g7f', '3c3d']);
    expect(positionSfen(baseState(s))).toBe(before);
    expect(positionSfen(initial)).toBe(before);
  });
});

describe('手番の扱い', () => {
  it('手番側の駒を動かしたら手番が進む（指し手だから）', () => {
    const s = applyStudyMoves(initial, ['7g7f']);
    expect(currentState(s).sideToMove).toBe('gote');
  });

  it('相手側の駒を動かしたときは進めない（編集だから）', () => {
    // 初手から後手の駒（3c の歩）を動かす＝編集
    const s = applyStudyMoves(initial, ['3c3d']);
    expect(currentState(s).sideToMove).toBe('sente');
  });

  it('手番トグルで入れ替えられる（prd/12 §2.3）', () => {
    const s = toggleTurn(createStudySession(initial));
    expect(currentState(s).sideToMove).toBe('gote');
    expect(isStudying(s)).toBe(true);
  });
});

describe('駒を取る / 成る', () => {
  it('相手の駒に重ねたら動かした側の持ち駒になる', () => {
    const s = applyStudyMoves(initial, ['8h2b']);
    expect(handCount(currentState(s), 'sente', 'B')).toBe(1);
    expect(pieceAt(currentState(s), sq('2b'))).toEqual({ kind: 'B', side: 'sente' });
  });

  it('直前の手を成 / 不成で指し直せる（段は増えない）', () => {
    const plain = applyStudyMoves(initial, ['8h2b']);
    expect(canTogglePromotion(plain)).toBe(true);
    const promoted = togglePromotion(plain);
    expect(lastMove(promoted)).toBe('8h2b+');
    expect(pieceAt(currentState(promoted), sq('2b'))).toEqual({
      kind: '+B',
      side: 'sente',
    });
    expect(promoted.steps.length).toBe(plain.steps.length);
    // もう一度押せば不成へ戻る
    expect(lastMove(togglePromotion(promoted))).toBe('8h2b');
  });

  it('成れない駒（金）の手は切り替えられない', () => {
    const s = applyStudyMoves(initial, ['6i5h']);
    expect(canTogglePromotion(s)).toBe(false);
    expect(togglePromotion(s)).toBe(s);
  });

  it('編集で進んだ段は切り替えの対象にならない', () => {
    const s = toggleTurn(createStudySession(initial));
    expect(canTogglePromotion(s)).toBe(false);
  });

  /**
   * 🔴 **打った駒も成らせられる**（決定・2026-08-29）。USI に「成って打つ」表記は無いが、
   * 検討盤は合法性を問わないフル編集（prd/12 §2.5 / §3.2）で、「５五に成銀がある局面」は
   * エンジンにも渡せる正当な局面。**表記の都合で編集を禁じない。**
   *
   * 🔒 ただしその段は `move`（`B*5e`）を適用した局面と**一致しない**ので、
   * **直前の手の採点からは外す**（最善との比較が嘘になる）。
   */
  describe('打った駒の成り', () => {
    /** 角を持ち駒にし、その角を５五へ打った状態 */
    // 角を交換して先手番にし、持ち駒の角を打つ（採点の対象になる、手番側のルールどおりの手）
    const dropped = () =>
      tapSquare(
        tapHand(applyStudyMoves(initial, ['7g7f', '3c3d', '8h2b+', '3a2b']), 'sente', 'B'),
        sq('5e'),
      );

    it('駒打ちの直後も成らせられ、もう一度押せば戻る', () => {
      const s = dropped();
      expect(lastMove(s)).toBe('B*5e');
      expect(canTogglePromotion(s)).toBe(true);
      expect(isLastMovePromoted(s)).toBe(false);

      const promoted = togglePromotion(s);
      expect(pieceAt(currentState(promoted), sq('5e'))).toEqual({
        kind: '+B',
        side: 'sente',
      });
      // ⚠ USI は打った手のまま（`B*5e+` とは書けない）。段も増えない
      expect(lastMove(promoted)).toBe('B*5e');
      expect(isLastMovePromoted(promoted)).toBe(true);
      expect(promoted.steps.length).toBe(s.steps.length);
      // 持ち駒は増減しない（打ち直しではなく成りの変更）
      expect(handCount(currentState(promoted), 'sente', 'B')).toBe(0);

      const back = togglePromotion(promoted);
      expect(pieceAt(currentState(back), sq('5e'))).toEqual({
        kind: 'B',
        side: 'sente',
      });
      expect(isLastMovePromoted(back)).toBe(false);
    });

    it('🔒 成らせた段は採点の対象外（戻せばまた対象になる）', () => {
      const s = dropped();
      expect(lastMoveGradeTarget(s)?.move).toBe('B*5e');

      const promoted = togglePromotion(s);
      // `B*5e` を適用した局面と一致しないので、最善との比較ができない
      expect(lastMoveGradeTarget(promoted)).toBeNull();
      // 局面評価そのものは従来どおり出せる
      expect(positionEvalTarget(promoted).from).toBe(currentState(promoted));

      expect(lastMoveGradeTarget(togglePromotion(promoted))?.move).toBe('B*5e');
    });

    it('成れない駒（金）を打った直後は切り替えられない', () => {
      // ▲６八金を駒台へ移してから打つ（金は成れない）
      let s = tapSquare(createStudySession(initial), sq('6i'));
      s = tapHand(s, 'sente');
      s = tapHand(s, 'sente', 'G');
      s = tapSquare(s, sq('5e'));
      expect(lastMove(s)).toBe('G*5e');
      expect(canTogglePromotion(s)).toBe(false);
      expect(togglePromotion(s)).toBe(s);
    });
  });

  /** 🔴 回帰: 盤上の手の成り / 不成は従来どおり（採点の対象からも外れない） */
  it('盤上の手を成らせても採点の対象のまま', () => {
    const promoted = togglePromotion(applyStudyMoves(initial, ['7g7f', '3c3d', '8h2b']));
    expect(lastMove(promoted)).toBe('8h2b+');
    expect(isLastMovePromoted(promoted)).toBe(true);
    expect(lastMoveGradeTarget(promoted)?.move).toBe('8h2b+');
  });
});

/**
 * 駒台での受け渡し（prd/12 §3.2・決定 2026-08-28）。
 *
 * 🔴 **駒箱は持たない。** 駒箱は「盤にも持ち駒にもない駒」の置き場だが、実際には
 * 盤から抜いた駒の**退避先でしかない**ので、駒台がその役を兼ねれば要らなくなる。
 * 駒の総数は元から変えられないので、失われる機能もない。
 */
describe('駒台での受け渡し', () => {
  it('盤の駒を選んで駒台の空き部分を叩くと、その側の持ち駒になる', () => {
    let s = tapSquare(createStudySession(initial), sq('7g'));
    s = tapHand(s, 'gote'); // 受け皿（駒種を指さない）
    expect(handCount(currentState(s), 'gote', 'P')).toBe(1);
    expect(pieceAt(currentState(s), sq('7g'))).toBeNull();
    // 編集なので指し手ではない（名指し評価の対象にならない）
    expect(lastMove(s)).toBeNull();
  });

  it('相手の駒台にも入れられる（フル編集）', () => {
    // 後手の歩を先手の駒台へ
    let s = tapSquare(createStudySession(initial), sq('3c'));
    s = tapHand(s, 'sente');
    expect(handCount(currentState(s), 'sente', 'P')).toBe(1);
    expect(handCount(currentState(s), 'gote', 'P')).toBe(0);
  });

  it('成駒は生駒に戻って駒台へ入る', () => {
    // ▲８八角で２二の角を取り、成にしてから駒台へ移す
    let s = togglePromotion(applyStudyMoves(initial, ['8h2b']));
    expect(pieceAt(currentState(s), sq('2b'))).toEqual({ kind: '+B', side: 'sente' });
    s = tapSquare(s, sq('2b'));
    s = tapHand(s, 'sente');
    expect(handCount(currentState(s), 'sente', 'B')).toBe(2);
    expect(pieceAt(currentState(s), sq('2b'))).toBeNull();
  });

  /**
   * 🔴 回帰（レビュー指摘 `OCL-3528F9AD`）。玉は持ち駒にできないので、駒台へ移すと
   * **盤から消えるだけ**になる。駒箱 UI を廃止した今、消えた玉を盤へ戻す手段は undo しか
   * 無く、undo 後に別の編集をすれば redo 分が捨てられて**セッション内で永久に失われる**。
   * 駒箱廃止の根拠（駒の総数は変わらない）と矛盾するので、**移せないようにする**。
   */
  it('🔴 玉は駒台へ移せない（受け皿が出ず、叩いても局面が変わらない）', () => {
    const picked = tapSquare(createStudySession(initial), sq('5i'));
    expect(picked.selection).toEqual({ kind: 'square', square: sq('5i') });
    // 受け皿（「+」）の出る条件が false になる
    expect(canPutSelectionOnHand(picked)).toBe(false);

    // 万一叩かれても局面は変わらない（選択が解けるだけ・段も積まれない）
    const after = tapHand(picked, 'sente');
    expect(currentState(after)).toBe(currentState(picked));
    expect(after.steps.length).toBe(1);
    expect(after.selection).toBeNull();
    expect(pieceAt(currentState(after), sq('5i'))).toEqual({ kind: 'K', side: 'sente' });
  });

  it('玉以外は駒台へ移せる（成駒も生駒として戻せる）', () => {
    // ⚠ `moveToHand` が持ち駒に入れないのは玉だけ。他に戻せない駒種は無い
    for (const usi of ['7g', '8h', '2h', '1a', '4a']) {
      const picked = tapSquare(createStudySession(initial), sq(usi));
      expect(canPutSelectionOnHand(picked)).toBe(true);
    }
    // 成駒（と金）も生駒として駒台へ入る
    const promoted = togglePromotion(applyStudyMoves(initial, ['8h2b']));
    expect(canPutSelectionOnHand(tapSquare(promoted, sq('2b')))).toBe(true);
  });

  it('駒を選んでいなければ受け皿は出ない', () => {
    expect(canPutSelectionOnHand(createStudySession(initial))).toBe(false);
    // 駒台の駒を選んでいるときも出ない（行き先は盤のマス）
    const s = tapHand(applyStudyMoves(initial, ['8h2b']), 'sente', 'B');
    expect(canPutSelectionOnHand(s)).toBe(false);
  });

  it('駒を選んでいなければ、空き部分を叩いても何も起きない', () => {
    const s = createStudySession(initial);
    // 選択も始まらないし、段も積まれない
    expect(tapHand(s, 'sente')).toBe(s);
    expect(tapHand(s, 'gote')).toBe(s);
  });

  it('駒台の駒を選んで盤を叩くと打てる（USI は駒打ちの形）', () => {
    let s = tapSquare(createStudySession(initial), sq('7g'));
    s = tapHand(s, 'sente'); // 受け皿へ移す
    s = tapHand(s, 'sente', 'P'); // その歩を選ぶ
    s = tapSquare(s, sq('7e')); // 7 筋は歩が無いので二歩にならない
    expect(lastMove(s)).toBe('P*7e');
    expect(pieceAt(currentState(s), sq('7e'))).toEqual({ kind: 'P', side: 'sente' });
    expect(handCount(currentState(s), 'sente', 'P')).toBe(0);
    // 手番側の駒を打ったので手番が進む（盤上の駒を動かしたときと同じ規則）
    expect(currentState(s).sideToMove).toBe('gote');
    // 打った手はそのまま採点の対象になる
    expect(lastMoveGradeTarget(s)?.move).toBe('P*7e');
  });

  it('相手側の持ち駒を打っても手番は進まない（指し手ではなく編集）', () => {
    // 先手が角を取ると手番は後手へ。そこで**先手の**持ち駒を打つのは編集
    let s = applyStudyMoves(initial, ['8h2b']);
    expect(currentState(s).sideToMove).toBe('gote');
    s = tapHand(s, 'sente', 'B');
    s = tapSquare(s, sq('5e'));
    expect(lastMove(s)).toBe('B*5e');
    expect(pieceAt(currentState(s), sq('5e'))).toEqual({ kind: 'B', side: 'sente' });
    expect(currentState(s).sideToMove).toBe('gote');
  });

  it('駒台の駒はもう一度叩けば選択解除、別の駒種を叩けば選び直し', () => {
    let s = applyStudyMoves(initial, ['8h2b']);
    s = tapHand(s, 'sente', 'B');
    expect(s.selection).toEqual({ kind: 'hand', side: 'sente', piece: 'B' });
    expect(tapHand(s, 'sente', 'B').selection).toBeNull();
    // 持っていない駒種へは移らない（選択が外れるだけ）
    expect(tapHand(s, 'sente', 'R').selection).toBeNull();
  });

  it('持っていない駒は選べない', () => {
    const s = tapHand(createStudySession(initial), 'sente', 'R');
    expect(s.selection).toBeNull();
  });
});

/**
 * undo / redo（prd/12 §3.1・決定 2026-08-28）。
 *
 * 🔴 検討中は既存のコントローラー行（◀ ▶ ≪ ≫）が検討の操作になる。**専用ボタンを
 * 増やすより既存の操作子に意味を持たせる**というユーザ判断で、
 * 「検討中に手送りしたら検討を破棄する」は撤回された。
 */
describe('undo と redo', () => {
  it('1 段ずつ戻り、起点より手前へは行かない', () => {
    const s = applyStudyMoves(initial, ['7g7f', '3c3d']);
    expect(s.cursor).toBe(2);
    const back = undo(undo(undo(s)));
    expect(back.cursor).toBe(0);
    expect(positionSfen(currentState(back))).toBe(positionSfen(initial));
  });

  it('🔴 起点まで戻しても検討からは抜けない（◀ が無効になるだけ）', () => {
    // 抜けると同じ ◀ が 1 回のタップで「undo」から「棋譜の手送り」へ意味を変える
    const back = undoAll(applyStudyMoves(initial, ['7g7f', '3c3d']));
    expect(back.cursor).toBe(0);
    expect(isStudying(back)).toBe(true);
    expect(canUndo(back)).toBe(false);
    expect(canRedo(back)).toBe(true);
  });

  it('戻したぶんは redo でやり直せる（手順は捨てない）', () => {
    const s = applyStudyMoves(initial, ['7g7f', '3c3d']);
    const back = undo(undo(s));
    expect(canRedo(back)).toBe(true);
    const again = redo(redo(back));
    expect(again.cursor).toBe(2);
    expect(positionSfen(currentState(again))).toBe(positionSfen(currentState(s)));
    expect(canRedo(again)).toBe(false);
  });

  it('≪ ≫ は起点と最後へ一息に動く', () => {
    const s = applyStudyMoves(initial, ['7g7f', '3c3d', '2g2f']);
    expect(undoAll(s).cursor).toBe(0);
    expect(redoAll(undoAll(s)).cursor).toBe(3);
    // 端で押しても何も起きない（局面は動かない）
    expect(currentState(redoAll(s))).toBe(currentState(s));
    expect(currentState(undoAll(undoAll(s)))).toBe(currentState(undoAll(s)));
  });

  it('🔴 戻した先で新しい手を指すと、その先の redo 分は捨てる（一本道を保つ）', () => {
    const s = applyStudyMoves(initial, ['7g7f', '3c3d']);
    let back = undo(s); // ▲７六歩まで戻す
    expect(canRedo(back)).toBe(true);
    back = tapSquare(back, sq('8c')); // 別の手を指す
    back = tapSquare(back, sq('8d'));
    expect(lastMove(back)).toBe('8c8d');
    expect(back.steps.length).toBe(3);
    expect(back.cursor).toBe(2);
    // △３四歩は消えた（分岐ツリーにはしない。prd/12 §3.2）
    expect(canRedo(back)).toBe(false);
  });

  it('成 / 不成の指し直しも、その先の redo 分を捨てる', () => {
    const s = applyStudyMoves(initial, ['8h2b', '3a2b']);
    const back = togglePromotion(undo(s));
    expect(lastMove(back)).toBe('8h2b+');
    expect(canRedo(back)).toBe(false);
    expect(back.steps.length).toBe(2);
  });

  it('「棋譜に戻る」だけが検討の出口', () => {
    const s = resetStudy(applyStudyMoves(initial, ['7g7f', '3c3d', '2g2f']));
    expect(isStudying(s)).toBe(false);
    expect(currentState(s)).toBe(initial);
  });

  it('戻した位置から評価できる（採点は戻した先の手が対象）', () => {
    const s = undo(applyStudyMoves(initial, ['7g7f', '3c3d']));
    expect(lastMoveGradeTarget(s)).toEqual({
      target: { sfen: positionSfen(initial), move: null, from: initial },
      move: '7g7f',
    });
    expect(positionEvalTarget(s).sfen).toBe(positionSfen(currentState(s)));
  });

  /**
   * 🔴 回帰（レビュー指摘 `OCL-753E7A28`）。cursor 方式へ変えたとき、直前の手を対象に
   * する評価の**基点だけが配列末尾基準のまま**取り残されていた。undo して redo 分が
   * 残っていると「送る局面・手」と「検証と PV 再生に使う局面」がずれ、正しい要求を
   * 誤って弾いたり、**返ってきた咎め筋を別の盤から再生**したりする。
   */
  it('🔴 undo して redo 分が残っていても、送り先と基点が cursor に揃う', () => {
    const full = applyStudyMoves(initial, ['7g7f', '3c3d', '2g2f']);
    const s = undo(undo(full)); // ▲７六歩まで戻す（redo 分が 2 段残っている）
    expect(canRedo(s)).toBe(true);

    const grade = lastMoveGradeTarget(s);
    expect(grade?.move).toBe('7g7f');
    // 送る SFEN も基点も cursor の 1 つ手前（= 初期局面）で、末尾の局面ではない
    expect(grade?.target.sfen).toBe(positionSfen(initial));
    expect(grade?.target.from).toBe(initial);
    expect(grade?.target.from).not.toBe(currentState(full));

    // 局面評価の側も cursor の局面（末尾ではない）
    const position = positionEvalTarget(s);
    expect(position.from).toBe(currentState(s));
    expect(position.sfen).toBe(positionSfen(currentState(s)));
  });
});

describe('評価の送り先', () => {
  it('局面評価は現在の検討局面をそのまま送る', () => {
    const s = applyStudyMoves(initial, ['7g7f']);
    expect(positionEvalTarget(s)).toEqual({
      sfen: positionSfen(currentState(s)),
      move: null,
      from: currentState(s),
    });
  });

  /**
   * 🔴 **web の評価ボタンは 1 つ**（決定 2026-08-29）。直前の手の採点に使うのは
   * **1 手前の「局面評価」**で、名指し評価（`go searchmoves`）ではない。
   * 送る `move` は null であること（＝局面評価であること）をここで固定する。
   */
  it('採点は「その手を指す前」の局面を、局面評価として送る', () => {
    const s = applyStudyMoves(initial, ['7g7f']);
    expect(lastMoveGradeTarget(s)).toEqual({
      // ⚠ 手を適用した後の局面を送ると、最善手が「次の手番の最善」になってしまう
      target: { sfen: positionSfen(initial), move: null, from: initial },
      move: '7g7f',
    });
  });

  it('検討していない / 直前が編集なら採点できない', () => {
    expect(lastMoveGradeTarget(createStudySession(initial))).toBeNull();
    expect(lastMoveGradeTarget(toggleTurn(createStudySession(initial)))).toBeNull();
  });
});

/**
 * 咎め筋（PV）の確定（prd/12 §3.2・決定 2026-09-01）。
 *
 * 🔒 **再生中の表示局面もこの関数が作る。** ここが壊れると「見ていた局面と確定する局面が
 * 違う」という、画面からは気づけない嘘になる。
 */
describe('咎め筋の確定（commitReplay）', () => {
  /** 7g7f → 3c3d → 8h2b+（角で角を取って成る）。取り・成りの両方を含む読み筋 */
  const PV = ['7g7f', '3c3d', '8h2b+'];

  it('何も積まないときは同じセッションを返す', () => {
    const s = createStudySession(initial);
    expect(commitReplay(s, PV, 0)).toBe(s);
    expect(commitReplay(s, [], 3)).toBe(s);
    expect(commitReplay(s, PV, -1)).toBe(s);
  });

  it('再生位置までを 1 手 1 段で積む', () => {
    const s = commitReplay(createStudySession(initial), PV, 2);
    // 起点 + 2 段
    expect(s.steps).toHaveLength(3);
    expect(s.cursor).toBe(2);
    expect(s.steps.map((st) => st.move)).toEqual([null, '7g7f', '3c3d']);
    // ⚠ `move` を適用した結果そのものなので、採点の対象になりうる
    expect(s.steps.every((st) => st.faithful)).toBe(true);
    expect(s.selection).toBeNull();
  });

  /**
   * 🔴 **表示と確定の同値性**（回帰の要）。再生中の盤は PV を `applyMove` で順に適用した
   * 局面を出しており、確定はその局面をそのまま手順へ積む。**別々に計算するとずれる。**
   */
  it('確定した局面は、PV を applyMove で辿った局面と一致する', () => {
    let expected = initial;
    for (const move of PV) expected = applyMove(expected, move);
    const s = commitReplay(createStudySession(initial), PV, PV.length);
    expect(positionSfen(currentState(s))).toBe(positionSfen(expected));
    // 途中の段も 1 手ずつ一致する
    let st = initial;
    for (let i = 0; i < PV.length; i++) {
      st = applyMove(st, PV[i]);
      expect(positionSfen(s.steps[i + 1].state)).toBe(positionSfen(st));
    }
  });

  it('undo で 1 手ずつ読み筋を戻れる（確定前の局面まで戻る）', () => {
    const before = applyStudyMoves(initial, ['2g2f']);
    const s = commitReplay(before, PV.slice(0, 2), 2);
    expect(canUndo(s)).toBe(true);
    const back = undo(undo(s));
    expect(currentState(back)).toBe(currentState(before));
    // ⚠ 戻したぶんはやり直せる（手順は捨てない）
    expect(canRedo(back)).toBe(true);
    expect(currentState(redo(redo(back)))).toBe(currentState(s));
  });

  it('戻した先で確定したら、その先のやり直し分は捨てる', () => {
    const s = undo(undo(applyStudyMoves(initial, ['7g7f', '3c3d'])));
    expect(canRedo(s)).toBe(true);
    const committed = commitReplay(s, PV, 1);
    expect(committed.steps).toHaveLength(2);
    expect(canRedo(committed)).toBe(false);
    expect(positionSfen(currentState(committed))).toBe(
      positionSfen(applyMove(initial, PV[0])),
    );
  });

  it('PV より深い再生位置を渡されても PV の長さまでしか積まない', () => {
    const s = commitReplay(createStudySession(initial), PV, 99);
    expect(s.steps).toHaveLength(PV.length + 1);
  });

  /**
   * 🔴 **採点の基点は `cursor` の 1 つ手前**（レビュー指摘 `OCL-753E7A28` と同種の穴）。
   * 確定した読み筋の続きに自分の手を指したとき、基点が配列の末尾基準だとずれる。
   */
  it('確定した続きに指した手は、確定した最後の局面を基点に採点される', () => {
    const committed = commitReplay(createStudySession(initial), PV, 2);
    const s = tapSquare(tapSquare(committed, sq('2g')), sq('2f'));
    expect(lastMoveGradeTarget(s)).toEqual({
      target: {
        sfen: positionSfen(currentState(committed)),
        move: null,
        from: currentState(committed),
      },
      move: '2g2f',
    });
  });

  it('成りを含む読み筋を確定したら、その手を不成で指し直せる', () => {
    const s = commitReplay(createStudySession(initial), PV, 3);
    expect(lastMove(s)).toBe('8h2b+');
    expect(isLastMovePromoted(s)).toBe(true);
    expect(canTogglePromotion(s)).toBe(true);
    // ⚠ 段は積み増さず**差し替える**（成 / 不成は 1 つの手の 2 つの形）
    const retried = togglePromotion(s);
    expect(retried.steps).toHaveLength(s.steps.length);
    expect(lastMove(retried)).toBe('8h2b');
  });

  /**
   * ⚠ **適用器は `applyMove`**（`movePiece` + `advanceTurn` ではない）。
   * 駒を取れば持ち駒に入る——再生中に見ていた盤がそうなっている。
   */
  it('読み筋で取った駒は持ち駒に入る', () => {
    const s = commitReplay(createStudySession(initial), PV, 3);
    expect(handCount(currentState(s), 'sente', 'B')).toBe(1);
    expect(currentState(s).sideToMove).toBe('gote');
  });
});

/** 選択だけを解く（再生を始めるときに使う。prd/12 §3.2） */
describe('clearSelection', () => {
  it('選択が無ければ同じセッションを返す', () => {
    const s = createStudySession(initial);
    expect(clearSelection(s)).toBe(s);
  });

  it('局面・手順は動かさずに選択だけ落とす', () => {
    const s = tapSquare(applyStudyMoves(initial, ['7g7f']), sq('2g'));
    expect(s.selection).not.toBeNull();
    const cleared = clearSelection(s);
    expect(cleared.selection).toBeNull();
    expect(cleared.steps).toBe(s.steps);
    expect(cleared.cursor).toBe(s.cursor);
  });
});

describe('ルールどおりのモード（出題。prd/13 §7.1）', () => {
  // 平手の先手番に、先手・後手とも金を 1 枚ずつ持たせた局面
  const withGold = parseSfen('lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b Gg 1')!;
  const rules = () => createStudySession(withGold, 'rules');

  it('相手の駒は選べない・手番側の駒は選べる', () => {
    expect(tapSquare(rules(), sq('3c')).selection).toBeNull();
    expect(tapSquare(rules(), sq('7g')).selection).toEqual({ kind: 'square', square: sq('7g') });
  });

  it('行き先の外を叩いても何も起きない（選択も解かない）・行き先の中なら指す', () => {
    const selected = tapSquare(rules(), sq('7g'));
    const ignored = tapSquare(selected, sq('7e'));
    expect(ignored).toBe(selected);
    const moved = tapSquare(selected, sq('7f'));
    expect(lastMove(moved)).toBe('7g7f');
    expect(currentState(moved).sideToMove).toBe('gote');
  });

  it('同じマスをもう一度叩けば選択を解く', () => {
    expect(tapSquare(tapSquare(rules(), sq('7g')), sq('7g')).selection).toBeNull();
  });

  it('🔴 盤の駒を選択中に駒台を叩いたら、その持ち駒の選択に切り替える（駒台へ移さない）', () => {
    const switched = tapHand(tapSquare(rules(), sq('7g')), 'sente', 'G');
    expect(switched.selection).toEqual({ kind: 'hand', side: 'sente', piece: 'G' });
    expect(isStudying(switched)).toBe(false);
    expect(pieceAt(currentState(switched), sq('7g'))).toEqual({ side: 'sente', kind: 'P' });
    expect(handCount(currentState(switched), 'sente', 'P')).toBe(0);
    expect(canPutSelectionOnHand(tapSquare(rules(), sq('7g')))).toBe(false);
  });

  it('相手の駒台・持っていない駒種・受け皿は何も起きない', () => {
    const selected = tapSquare(rules(), sq('7g'));
    expect(tapHand(selected, 'gote', 'G')).toBe(selected);
    expect(tapHand(selected, 'sente', 'R')).toBe(selected);
    expect(tapHand(selected, 'sente')).toBe(selected);
  });

  it('打てるのは空いたマスだけ・打った駒は成らせない', () => {
    const hand = tapHand(rules(), 'sente', 'G');
    expect(tapSquare(hand, sq('7g'))).toBe(hand);
    const dropped = tapSquare(hand, sq('5e'));
    expect(lastMove(dropped)).toBe('G*5e');
    expect(canTogglePromotion(dropped)).toBe(false);
  });

  it('成れる手だけ成 / 不成を切り替えられる', () => {
    // 角道を開けて角を敵陣へ（成れる手）
    const session = applyStudyMoves(withGold, ['7g7f', '3c3d', '8h2b'], 'rules');
    expect(lastMove(session)).toBe('8h2b');
    expect(canTogglePromotion(session)).toBe(true);
    expect(lastMove(togglePromotion(session))).toBe('8h2b+');
  });

  it('モードは手順を進めても・最初に戻しても保たれる', () => {
    const moved = tapSquare(tapSquare(rules(), sq('7g')), sq('7f'));
    expect(moved.mode).toBe('rules');
    expect(resetStudy(moved).mode).toBe('rules');
    expect(undo(moved).mode).toBe('rules');
  });

  it('塗りは選択中の駒の行き先', () => {
    expect(selectionDestinations(tapSquare(rules(), sq('7g')))).toEqual([sq('7f')]);
    expect(selectionDestinations(rules())).toBeNull();
  });
});

describe('指した直後の成り方（出題。prd/13 §7.1・2026-10-29）', () => {
  // 先手: 1四の歩・2四の香・3四の桂・4四の銀・6九の龍と持ち駒の歩
  const pos = parseSfen('4k4/9/9/5SNLP/9/9/9/9/3+RK4 b P 1')!;
  const played = (move: string) => {
    const session = applyStudyMoves(pos, [move], 'rules');
    // 手が盤で指せたことまで確かめる（指せないと起点のままで、どれも none になる）
    expect(lastMove(session)).toBe(move);
    return session;
  };

  it('任意成りは choose（成りの領域に入る・領域の中で動く）', () => {
    expect(promotionNeedOf(played('1d1c'))).toBe('choose');
    expect(promotionNeedOf(played('4d4c'))).toBe('choose');
    expect(promotionNeedOf(played('2d2b'))).toBe('choose'); // 香の 2 段目は不成で指せる
  });

  it('不成だと行き所のない駒になる手は must（香の 1 段目・桂の 2 段目）', () => {
    expect(promotionNeedOf(played('2d2a'))).toBe('must');
    expect(promotionNeedOf(played('3d2b'))).toBe('must');
  });

  it('成れない手は none（領域に出入りしない・打つ・玉・成駒・まだ指していない）', () => {
    expect(promotionNeedOf(played('4d5e'))).toBe('none');
    expect(promotionNeedOf(played('P*5e'))).toBe('none');
    expect(promotionNeedOf(played('5i5h'))).toBe('none');
    expect(promotionNeedOf(played('6i6a'))).toBe('none'); // 龍は成れない
    expect(promotionNeedOf(createStudySession(pos, 'rules'))).toBe('none');
  });

  it('🔒 見るのは盤上の移動で、今の形は問わない（成らせた後も choose のまま）', () => {
    expect(promotionNeedOf(togglePromotion(played('1d1c')))).toBe('choose');
  });

  it('withPromotion は指定した形にする（その形なら同じオブジェクト）', () => {
    const plain = played('1d1c');
    expect(withPromotion(plain, false)).toBe(plain);
    const promoted = withPromotion(plain, true);
    expect(lastMove(promoted)).toBe('1d1c+');
    expect(pieceAt(currentState(promoted), sq('1c'))).toEqual({ side: 'sente', kind: '+P' });
    expect(lastMove(withPromotion(promoted, false))).toBe('1d1c');
    // 成らなければいけない手を成らせる
    expect(lastMove(withPromotion(played('2d2a'), true))).toBe('2d2a+');
  });

  it('成れない手は withPromotion でも変わらない', () => {
    const dropped = played('P*5e');
    expect(withPromotion(dropped, true)).toBe(dropped);
  });
});

describe('自由編集のモード（検討盤。既定）', () => {
  it('盤の駒を選択中に駒台を叩けば、その駒は駒台へ移る（従来どおり）', () => {
    const session = tapHand(tapSquare(createStudySession(initial), sq('7g')), 'sente', 'P');
    expect(session.mode).toBe('free');
    expect(pieceAt(currentState(session), sq('7g'))).toBeNull();
    expect(handCount(currentState(session), 'sente', 'P')).toBe(1);
  });
});

describe('成 / 不成の選択待ち（出題・検討盤。prd/13 §7.1・prd/12 §3.2）', () => {
  // 先手: 1四の歩・2四の香・4四の銀・持ち駒の歩。後手: 9六の歩
  const pos = parseSfen('4k4/9/9/5S1LP/9/p8/9/9/4K4 b P 1')!;
  /** 叩く前のセッションから 2 回叩いて指し、成り方を決める（画面の流れと同じ） */
  const play = (before: ReturnType<typeof createStudySession>, from: string, to: string) =>
    resolvePromotion(before, tapSquare(tapSquare(before, sq(from)), sq(to)));

  for (const mode of ['rules', 'free'] as const) {
    describe(mode, () => {
      const start = () => createStudySession(pos, mode);

      it('任意成りは選択待ちになり、盤は不成の形のまま', () => {
        const choosing = play(start(), '1d', '1c');
        expect(isChoosingPromotion(choosing)).toBe(true);
        expect(lastMove(choosing)).toBe('1d1c');
        expect(promotionChoiceOf(choosing)).toEqual({ square: sq('1c'), side: 'sente', piece: 'P' });
      });

      it('choosePromotion で成 / 不成に決まり、選択待ちが解ける', () => {
        const choosing = play(start(), '4d', '4c');
        const promoted = choosePromotion(choosing, true);
        expect(lastMove(promoted)).toBe('4d4c+');
        expect(pieceAt(currentState(promoted), sq('4c'))).toEqual({ side: 'sente', kind: '+S' });
        expect(isChoosingPromotion(promoted)).toBe(false);
        const plain = choosePromotion(choosing, false);
        expect(lastMove(plain)).toBe('4d4c');
        expect(isChoosingPromotion(plain)).toBe(false);
        expect(currentState(plain).sideToMove).toBe('gote');
      });

      it('cancelPromotion で指す前の局面へ戻り、選択も解ける', () => {
        const choosing = play(start(), '1d', '1c');
        const cancelled = cancelPromotion(choosing);
        expect(isStudying(cancelled)).toBe(false);
        expect(cancelled.selection).toBeNull();
        expect(isChoosingPromotion(cancelled)).toBe(false);
        expect(currentState(cancelled)).toBe(pos);
      });

      it('成らなければいけない手は聞かずに成る（香の 1 段目）', () => {
        const forced = play(start(), '2d', '2a');
        expect(isChoosingPromotion(forced)).toBe(false);
        expect(lastMove(forced)).toBe('2d2a+');
      });

      it('成れない手・打つ手・選択だけの変化は聞かない', () => {
        const plain = play(start(), '4d', '5e');
        expect(isChoosingPromotion(plain)).toBe(false);
        expect(lastMove(plain)).toBe('4d5e');
        const held = tapHand(start(), 'sente', 'P');
        const dropped = resolvePromotion(held, tapSquare(held, sq('5c')));
        expect(lastMove(dropped)).toBe('P*5c');
        expect(isChoosingPromotion(dropped)).toBe(false);
        const picked = tapSquare(start(), sq('1d'));
        expect(resolvePromotion(start(), picked)).toBe(picked);
      });

      it('選択待ちでなければ choosePromotion / cancelPromotion は何もしない', () => {
        const s = start();
        expect(choosePromotion(s, true)).toBe(s);
        expect(cancelPromotion(s)).toBe(s);
        expect(promotionChoiceOf(s)).toBeNull();
      });
    });
  }

  describe('free（検討盤）だけの規則', () => {
    const start = () => createStudySession(pos, 'free');

    it('🔒 相手の駒は、その駒の持ち主から見た敵陣で決まる', () => {
      // 先手番のまま後手の歩を動かす。後手から見た敵陣（7〜9 段目）に入れば選択待ち
      const intoZone = play(start(), '9f', '9g');
      expect(isChoosingPromotion(intoZone)).toBe(true);
      expect(promotionChoiceOf(intoZone)).toEqual({ square: sq('9g'), side: 'gote', piece: 'P' });
      // 後手の歩が 3 段目へ下がっても（先手の敵陣だが、後手には自陣）聞かない
      expect(isChoosingPromotion(play(start(), '9f', '9c'))).toBe(false);
      // 後手の歩が 9 段目なら成らなければいけない
      expect(lastMove(play(start(), '9f', '9i'))).toBe('9f9i+');
    });

    it('敵陣から出る手も聞く', () => {
      const s = applyStudyMoves(pos, ['4d4c'], 'free');
      const back = play(toggleTurn(s), '4c', '4d');
      expect(isChoosingPromotion(back)).toBe(true);
    });

    it('取り消せば、指したときに捨てた redo 分も戻る', () => {
      const undone = undo(applyStudyMoves(pos, ['4d5e'], 'free'));
      expect(canRedo(undone)).toBe(true);
      const cancelled = cancelPromotion(play(undone, '1d', '1c'));
      expect(canRedo(cancelled)).toBe(true);
      expect(redo(cancelled).steps[1].move).toBe('4d5e');
    });

    it('決めた後も「成」ボタン（togglePromotion）で切り替えられる', () => {
      const plain = choosePromotion(play(start(), '1d', '1c'), false);
      expect(canTogglePromotion(plain)).toBe(true);
      expect(lastMove(togglePromotion(plain))).toBe('1d1c+');
    });
  });
});

describe('historyButtons（コントローラー行の ◀ ▶ を押せるか）', () => {
  const pos = parseSfen('4k4/9/9/5S1LP/9/p8/9/9/4K4 b P 1')!;

  it('検討していない・再生中は押せない。普段は undo / redo の可否のまま', () => {
    expect(historyButtons(createStudySession(pos), false)).toEqual({ canUndo: false, canRedo: false });
    const moved = applyStudyMoves(pos, ['4d5e'], 'free');
    expect(historyButtons(moved, true)).toEqual({ canUndo: false, canRedo: false });
    expect(historyButtons(moved, false)).toEqual({ canUndo: true, canRedo: false });
    expect(historyButtons(undo(moved), false)).toEqual({ canUndo: false, canRedo: true });
  });

  it('🔴 成 / 不成の選択待ちの間は両方押せる（押したら取り消しになる）', () => {
    const before = createStudySession(pos, 'free');
    const choosing = resolvePromotion(before, tapSquare(tapSquare(before, sq('1d')), sq('1c')));
    expect(isChoosingPromotion(choosing)).toBe(true);
    expect(historyButtons(choosing, false)).toEqual({ canUndo: true, canRedo: true });
  });
});

/** 🔴 回帰（2026-12-10）。玉のいるマスへ動かす・打つと、玉が盤から消えて戻せなくなっていた */
describe('自由編集では玉のいるマスへ動かせない', () => {
  it('盤の駒を玉の上へ動かしても局面は変わらず、選択だけ解ける', () => {
    const s = tapSquare(tapSquare(createStudySession(initial), sq('2h')), sq('5a'));
    expect(currentState(s)).toBe(initial);
    expect(isStudying(s)).toBe(false);
    expect(s.selection).toBeNull();
  });

  it('持ち駒を玉の上へ打っても局面は変わらず、選択だけ解ける', () => {
    const start = parseSfen('4k4/9/9/9/9/9/9/9/4K4 b G 1')!;
    const s = tapSquare(tapHand(createStudySession(start), 'sente', 'G'), sq('5a'));
    expect(currentState(s)).toBe(start);
    expect(s.selection).toBeNull();
  });
});

/** 🔴 回帰（2026-12-10）。配置の調整を、手番側の最善と比べて採点していた */
describe('採点するのは手番側のルールどおりの手だけ', () => {
  const tapMove = (from: string, to: string) =>
    tapSquare(tapSquare(createStudySession(initial), sq(from)), sq(to));

  it('手番側のルールどおりの手は採点する', () => {
    expect(lastMoveGradeTarget(tapMove('7g', '7f'))?.move).toBe('7g7f');
  });

  it('手番でない側の駒を動かした段（配置の調整）は採点しない', () => {
    const s = tapMove('3c', '3d');
    expect(lastMove(s)).toBe('3c3d');
    expect(lastMoveGradeTarget(s)).toBeNull();
  });

  it('手番側でも、動けないマスへ動かした段は採点しない', () => {
    expect(lastMoveGradeTarget(tapMove('7g', '7e'))).toBeNull();
  });

  it('二歩になる打ち方は採点しない', () => {
    const start = parseSfen('4k4/9/9/9/9/9/4P4/9/4K4 b P 1')!;
    const s = tapSquare(tapHand(createStudySession(start), 'sente', 'P'), sq('5d'));
    expect(lastMove(s)).toBe('P*5d');
    expect(lastMoveGradeTarget(s)).toBeNull();
  });
});

describe('shouldRecreateStudy（盤の持ち主の局面が変わったとき）', () => {
  const seen = { baseKey: '42:1:5', discardKey: '0' };

  it('検討していなければ、起点が変わったら作り直す', () => {
    expect(shouldRecreateStudy(seen, seen, false)).toBe(false);
    expect(shouldRecreateStudy(seen, { ...seen, baseKey: '43:-:0' }, false)).toBe(true);
  });

  it('🔴 検討中は起点が変わっても捨てない（解析の更新で読み筋が短くなった）', () => {
    expect(shouldRecreateStudy(seen, { ...seen, baseKey: '42:1:3' }, true)).toBe(false);
  });

  it('discardKey が変わったら検討中でも捨てる（出題の手順を叩いた）', () => {
    expect(shouldRecreateStudy(seen, { ...seen, discardKey: '1' }, true)).toBe(true);
  });
});
