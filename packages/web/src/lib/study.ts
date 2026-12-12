/**
 * 検討盤のセッション状態（prd/12 §3）。
 *
 * 🔒 **ロジックはここ（`.ts`）に置き、コンポーネントに埋めない。** web のテストは
 * `src` 配下の `*.test.ts` だけを対象にする（`vitest.config.ts`）ので、`.tsx` に書いた
 * 分岐は一切テストできない。タップ 2 段の解決・undo スタック・USI 手の組み立て・
 * 評価の送り先の決定は、すべてこのファイルの純関数で行う。
 *
 * 🔒 **盤面編集そのものは `shared/position-edit.ts` を組み合わせるだけ**（M2a）。
 * ここで駒の動かし方を再実装しない。
 *
 * 🔒 **`BoardState` は不変**。各操作は新しい `StudySession` を返し、元は書き換えない
 * （undo スタックが壊れるため）。
 *
 * ## 操作モデル: 選択 → 対象 の 2 段（prd/12 §3.1）
 *
 * 選べるものは 2 種類（盤のマス / 駒台の駒）で、**選んだ状態で別の場所を叩くと
 * そこが行き先になる**。ドラッグ&ドロップは採らない。
 *
 * | 選択 → 叩いた先 | 起きること |
 * |---|---|
 * | マス → マス | `movePiece`（重ねた駒は動かした側の持ち駒へ） |
 * | マス → 駒台 | `moveToHand`（その側の持ち駒になる） |
 * | 駒台の駒 → マス | `dropFromHand`（打つ） |
 *
 * 同じものをもう一度叩けば選択解除。**行き先を選ぶ前なら選び直せる**ので、盤マスが
 * 44px 基準を下回る例外（prd/12 §3.3）をこの 2 段が支えている。
 *
 * 🔴 **駒箱は持たない**（prd/12 §3.2・決定 2026-08-28）。駒箱は「盤にも持ち駒にもない駒」の
 * 置き場だが、実際には**盤から抜いた駒の退避先でしかない**——駒台がその役を兼ねられる。
 * 駒の総数は元から変えられないので、失われる機能もない。
 * （駒箱の内訳を数える `pieceBox` は、使い道が無くなったので `shared` のテストの道具へ移した。）
 *
 * ## モード: 自由編集 / ルールどおり（2026-10-19 決定）
 *
 * - **`free`（自由編集。既定）**: 上の表のとおり。検討盤（`StudyBoard`）はこれ。合法性は問わない（prd/12 §2.5）。
 * - **`rules`（ルールどおり）**: 出題（prd/13 §7.1）が使う。
 *   - 選べるのは**手番側の駒と手番側の持ち駒だけ**（相手の駒・相手の駒台は叩いても何も起きない）
 *   - 行き先は `shared` の `moveDestinations` / `dropDestinations` の中だけ（外を叩いても無視）
 *   - 🔴 **盤の駒を選択中に駒台の駒を叩いたら、その持ち駒の選択に切り替える**（駒台へ移さない）
 *   - 成 / 不成の指し直しは**成れる手だけ**（`shared` の `canPromoteMove`。server の検証と同じ出所）
 *   🔒 **合法手生成器ではない**（王手放置は見ない。打ち歩詰めだけは `dropDestinations` が外す。prd/13 §3）。
 *
 * ## 指した直後の成り方（両モード共通。prd/13 §7.1・prd/12 §3.2・2026-10-30）
 *
 * 盤上の手を指したら {@link resolvePromotion} で成り方を決める: 任意成りは盤の上で選ばせ（**選択待ち**。
 * {@link StudySession.promotionChoice}）、成らなければいけない手は黙って成らせ、それ以外（打つ手を含む）はそのまま。
 * 選択待ちは {@link choosePromotion} で確定し、{@link cancelPromotion} で指す前へ戻す。
 * ⚠ 検討盤（`free`）は指した後の「成」ボタン（{@link togglePromotion}）も残す——局面を自由に作るため。
 */
import {
  applyMove,
  canPromote,
  canPromoteMove,
  dropDestinations,
  dropFromHand,
  handCount,
  moveDestinations,
  movePiece,
  moveToHand,
  mustPromoteMove,
  pieceAt,
  positionSfen,
  setPromoted,
  toggleSideToMove,
  unpromoted,
  type BoardState,
  type HandPieceKind,
  type PieceKind,
  type Side,
  type SquareRef,
} from 'shared';

/**
 * 盤操作のモード（冒頭の「モード」）。`free` は検討盤のフル編集、`rules` は出題の「指せる手だけ」
 */
export type StudyMode = 'free' | 'rules';

/** 選択中のもの。行き先を叩くまで保持する */
export type StudySelection =
  | { kind: 'square'; square: SquareRef }
  | { kind: 'hand'; side: Side; piece: HandPieceKind };

/** 手順 1 段。`steps[0]` は起点（棋譜の局面）で `move` は常に null */
export interface StudyStep {
  state: BoardState;
  /**
   * この局面に至った**盤上の手**（USI）。持ち駒・手番の編集で進んだ段は null。
   *
   * この 1 本に **3 つの用途**がぶら下がっている:
   * 1. 盤の**直前手の強調**（移動先を取る）
   * 2. **成 / 不成の指し直し**（{@link togglePromotion}）
   * 3. **直前の手の採点**（{@link lastMoveGradeTarget}）
   */
  move: string | null;
  /**
   * `move` を 1 つ前の局面へ適用した結果が、この段の局面と**一致するか**。
   *
   * 🔴 **一致しない段がある**（決定・2026-08-29）: **打った駒を後から成らせた段**。
   * USI に「成って打つ」表記は無い（`P*5e+` は書けない）ので `move` は `P*5e` のままだが、
   * 局面には成駒が乗っている。検討盤は合法性を問わないフル編集（prd/12 §2.5 / §3.2）なので
   * 局面としては正当だが、**`move` を適用した局面とは別物**になる。
   *
   * 🔒 **3 つの用途のうち、これで分かれるのは採点だけ。** 強調（移動先は同じ）と
   * 成 / 不成の切り替え（むしろこの段が対象）は `move` だけで足りる。
   * 採点は「1 手前の局面の最善」と「その手を指した結果」を突き合わせるので、
   * **局面が `move` の結果と一致しないと比較そのものが嘘になる**。
   * → **state を増やさずフラグ 1 つ**で、採点の可否だけを分ける。
   *
   * 🔴 **手番側のルールどおりの手でない段も false**（`isRuleMove`。決定・2026-12-10）。手番でない側の駒を動かした段は
   * 配置の調整で、手番側の最善と比べる意味が無い。動けないマスへの移動・二歩なども同じ。
   */
  faithful: boolean;
}

/**
 * 検討セッション。**一本道 + undo / redo**（prd/12 §3.2。分岐ツリーは持たない）。
 * セッション内限定で保存しない。
 *
 * 🔴 **undo スタックではなく「手順の配列 + 現在位置」で持つ**（決定・2026-08-28）。
 * 検討中は ◀ ▶ が undo / redo に変わる（prd/12 §3.1）ので、**戻した先から
 * やり直せる**必要がある。捨ててしまう undo スタックでは redo が作れない。
 */
export interface StudySession {
  /** 手順の全体。`steps[0]` が起点で、`cursor` より後ろは「戻したぶん」 */
  steps: StudyStep[];
  /** 今どこを見ているか（0 = 起点）。`steps.length - 1` 未満なら redo できる */
  cursor: number;
  selection: StudySelection | null;
  /** 盤操作のモード。作ったときに決まり、以後変わらない */
  mode: StudyMode;
  /**
   * 成 / 不成の選択待ち（{@link resolvePromotion}）。null でなければ、最後の段は**不成の形で仮に指した手**。
   * 🔒 **選択待ちの間は {@link choosePromotion} / {@link cancelPromotion} 以外を呼ばない**——画面は
   * 盤・駒台・操作のどれを触っても取り消しに振り替える（出題も検討盤も同じ。prd/13 §7.1）
   */
  promotionChoice: PromotionChoiceState | null;
}

/** 成 / 不成の選択待ち。取り消したら `before`（指す前のセッション）へ戻す */
export interface PromotionChoiceState {
  before: StudySession;
}

/** 棋譜の局面を起点にセッションを作る（`mode` を省けば自由編集） */
export function createStudySession(base: BoardState, mode: StudyMode = 'free'): StudySession {
  return {
    steps: [{ state: base, move: null, faithful: true }],
    cursor: 0,
    selection: null,
    mode,
    promotionChoice: null,
  };
}

/** 現在の検討局面 */
export function currentState(session: StudySession): BoardState {
  return session.steps[session.cursor].state;
}

/** 起点（棋譜の局面） */
export function baseState(session: StudySession): BoardState {
  return session.steps[0].state;
}

/**
 * 検討が始まっているか（＝1 段でも進めたか）。
 * **これが true になって初めて操作パネルを出す**（段階的開示。prd/12 §3.1）。
 *
 * 🔴 **`cursor` では判定しない。** 起点まで戻しても検討からは抜けない
 * （prd/12 §3.1・決定 2026-08-28）——抜けると同じ ◀ が 1 回のタップで
 * 「undo」から「棋譜の手送り」へ意味を変えることになり分かりにくい。
 * 抜けるのは明示的に「棋譜に戻る」を押したときだけ。
 */
export function isStudying(session: StudySession): boolean {
  return session.steps.length > 1;
}

/** 現在位置の段に至った盤上の手（無ければ null） */
export function lastMove(session: StudySession): string | null {
  return session.steps[session.cursor].move;
}

/** 盤の持ち主が今見ている局面の鍵（`StudyBoard` の props） */
export interface StudyBaseKeys {
  baseKey: string;
  discardKey: string;
}

/**
 * 盤の持ち主の局面が変わったとき、検討を作り直すか。
 *
 * - `discardKey` が変わったら、検討中でも捨てる（出題の解答後に手順を叩いた。prd/13 §7.12）
 * - `baseKey` が変わったら、検討していなければ作り直す
 * - 🔴 **検討中は `baseKey` が変わっても捨てない**（決定・2026-12-10）。検討中は手送りできないので、変わるのは解析の更新
 *   （辿っていた読み筋が短くなる・消える）だけで、検討を抜けるのは「棋譜に戻る」だけ（prd/12 §3.1）。戻ったときに作り直す
 */
export function shouldRecreateStudy(seen: StudyBaseKeys, now: StudyBaseKeys, studying: boolean): boolean {
  if (seen.discardKey !== now.discardKey) return true;
  return seen.baseKey !== now.baseKey && !studying;
}

/** 1 手戻せるか（◀ の有効・無効） */
export function canUndo(session: StudySession): boolean {
  return session.cursor > 0;
}

/** やり直せるか（▶ の有効・無効） */
export function canRedo(session: StudySession): boolean {
  return session.cursor < session.steps.length - 1;
}

/* ---------- USI 座標 ---------- */

/** `board[row][col]` の添字 → USI 座標（例 `{row:6,col:2}` → `7g`） */
export function usiSquare({ row, col }: SquareRef): string {
  return `${9 - col}${String.fromCharCode(97 + row)}`;
}

/** USI 座標（例 `7g`）→ `board` の添字 */
export function squareOfUsi(usi: string): SquareRef {
  return { row: usi.charCodeAt(1) - 97, col: 9 - Number(usi[0]) };
}

/** 盤上の移動（`7g7f` / 成りは `7g7f+`） */
export function usiMoveOf(from: SquareRef, to: SquareRef, promote = false): string {
  return `${usiSquare(from)}${usiSquare(to)}${promote ? '+' : ''}`;
}

/** 駒打ち（`P*5e`） */
export function usiDropOf(kind: HandPieceKind, to: SquareRef): string {
  return `${kind}*${usiSquare(to)}`;
}

/* ---------- 内部ヘルパー ---------- */

function sameSquare(a: SquareRef, b: SquareRef): boolean {
  return a.row === b.row && a.col === b.col;
}

/**
 * 1 段進める。**局面が変わらなかったら段を積まない**（`position-edit` の関数は
 * 不正な入力で state をそのまま返すので、同一性で「効かなかった」を判定できる）。
 *
 * 🔴 **戻した先で新しい手を指したら、その先の redo 分は捨てる**（prd/12 §3.2）。
 * 手順は一本道のままにする——残すと分岐ツリーになり、後続候補に回した話に踏み込む。
 */
function push(
  session: StudySession,
  state: BoardState,
  move: string | null,
  faithful = true,
): StudySession {
  if (state === currentState(session)) return { ...session, selection: null };
  const steps = session.steps.slice(0, session.cursor + 1);
  steps.push({ state, move, faithful });
  return { ...session, steps, cursor: steps.length - 1, selection: null };
}

/**
 * 指した側の手番だったら手番を進める。
 *
 * ⚠ **`movePiece` 自体は手番を触らない**（M2a の純関数は「編集」なので当然）。
 * ただし検討盤では「手番側の駒を動かす」＝**指し手**なので、そのまま手番を渡さないと
 * 直後の「評価する」が**相手玉を取れる局面**として弾かれ、意味も合わない。
 * 相手側の駒を動かしたときは編集とみなして手番を触らない（手番トグルで直せる）。
 */
function advanceTurn(next: BoardState, moverSide: Side, before: BoardState): BoardState {
  if (next === before) return next;
  return moverSide === before.sideToMove ? toggleSideToMove(next) : next;
}

/* ---------- タップの解決 ---------- */

/**
 * 選択中の駒が動けるマス（prd/13 §3）。選択が無ければ null。
 * `rules` のモードはこの中しか行き先にしない。盤の塗り（着手可能マス）にも使う
 */
export function selectionDestinations(session: StudySession | null): SquareRef[] | null {
  if (!session?.selection) return null;
  const state = currentState(session);
  return session.selection.kind === 'square'
    ? moveDestinations(state, session.selection.square)
    : dropDestinations(state, session.selection.side, session.selection.piece);
}

/**
 * `rules` のモードで、その叩き方を受け付けるか（`free` は常に受け付ける）。
 * 受け付けない叩き方は**何も起きない**（選択も解かない）
 */
function acceptsSquareTap(session: StudySession, square: SquareRef): boolean {
  if (session.mode === 'free') return true;
  const state = currentState(session);
  const sel = session.selection;
  // 1 段目: 手番側の駒だけ選べる
  if (sel === null) return pieceAt(state, square)?.side === state.sideToMove;
  // 選択の解除（同じマスをもう一度叩く）は行き先の外でも通す
  if (sel.kind === 'square' && sameSquare(sel.square, square)) return true;
  return (selectionDestinations(session) ?? []).some((d) => sameSquare(d, square));
}

/** 盤のマスを叩いた */
export function tapSquare(session: StudySession, square: SquareRef): StudySession {
  if (!acceptsSquareTap(session, square)) return session;
  const state = currentState(session);
  const sel = session.selection;

  if (sel === null) {
    // 1 段目: 駒のあるマスだけ選べる（空きマスを叩いても何も起きない）
    return pieceAt(state, square)
      ? { ...session, selection: { kind: 'square', square } }
      : session;
  }

  if (sel.kind === 'square' && sameSquare(sel.square, square)) return { ...session, selection: null };

  // 🔴 **自由編集では玉のいるマスは行き先にならない**（決定・2026-12-10）。移しても打っても玉は持ち駒に入らず盤から消える
  // ——駒台へ移す経路を止めた理由（{@link canPutSelectionOnHand}）と同じ。`rules` は `acceptsSquareTap` が行き先を決める
  if (session.mode === 'free' && pieceAt(state, square)?.kind === 'K') return { ...session, selection: null };

  if (sel.kind === 'square') {
    const piece = pieceAt(state, sel.square);
    if (!piece) return { ...session, selection: null };
    const next = advanceTurn(movePiece(state, sel.square, square), piece.side, state);
    const move = usiMoveOf(sel.square, square);
    return push(session, next, move, isRuleMove(state, next, move));
  }

  // 持ち駒から打つ
  const next = advanceTurn(dropFromHand(state, sel.side, sel.piece, square), sel.side, state);
  const move = usiDropOf(sel.piece, square);
  return push(session, next, move, isRuleMove(state, next, move));
}

/**
 * `move` が `before` の**手番側のルールどおりの手**で、適用した結果が `after` と一致するか（{@link StudyStep.faithful}）。
 * 行き先が `shared` の指せるマス（`moveDestinations` / `dropDestinations`）の中で、成るなら成れる手。
 * 手番でない側の駒を動かした段は、`applyMove` がその手を読み飛ばすので一致しない。打った駒を成らせた段も一致しない
 */
function isRuleMove(before: BoardState, after: BoardState, move: string): boolean {
  const drop = move.match(/^([PLNSGBR])\*([1-9][a-i])$/);
  const to = squareOfUsi(drop ? drop[2] : move.slice(2, 4));
  const destinations = drop
    ? dropDestinations(before, before.sideToMove, drop[1] as HandPieceKind)
    : moveDestinations(before, squareOfUsi(move.slice(0, 2)));
  if (!destinations.some((d) => sameSquare(d, to))) return false;
  if (move.endsWith('+') && !canPromoteMove(before, move)) return false;
  return positionSfen(applyMove(before, move)) === positionSfen(after);
}

/**
 * 駒台を叩いた。`piece` を省くと**受け皿**（盤の駒を選んでいる間だけ出る）を叩いた扱い。
 *
 * 🔴 **これが駒箱の代わり**（prd/12 §3.2・決定 2026-08-28）。盤の駒を選んだ状態で
 * 駒台を叩けば、その駒はその側の持ち駒になる（成駒は生駒に戻る）。駒箱は
 * 「盤にも持ち駒にもない駒」の置き場だが、実際には**盤から抜いた駒の退避先でしかない**
 * ので、駒台がその役を兼ねれば UI に出す理由が無くなる。駒の総数は元から変えられない
 * ので、失われる機能もない。
 *
 * ⚠ 選択中のものがあるときは**叩いた駒種ではなく選択中の駒**が動く（行き先として
 * 振る舞う）。選択が無いときだけ、叩いた駒種そのものを選ぶ——**受け皿を叩いても
 * 何も起きない**（そこから選択が始まったりはしない）。
 *
 * 🔴 **玉は駒台へ移せない**（{@link canPutSelectionOnHand}）。受け皿の出る条件と
 * ここの両方で止める。
 */
export function tapHand(
  session: StudySession,
  side: Side,
  piece?: HandPieceKind,
): StudySession {
  const state = currentState(session);
  const sel = session.selection;

  if (session.mode === 'rules') return tapHandByRules(session, side, piece);

  if (sel === null) {
    if (!piece || handCount(state, side, piece) <= 0) return session;
    return { ...session, selection: { kind: 'hand', side, piece } };
  }

  if (sel.kind === 'square') {
    // 🔴 玉は移せない（下記の理由）。**局面を変えずに**選択だけ解く
    if (!canPutSelectionOnHand(session)) return { ...session, selection: null };
    return push(session, moveToHand(state, sel.square, side), null);
  }

  if (sel.side === side && sel.piece === piece) {
    return { ...session, selection: null };
  }
  // 別の持ち駒を叩いたら選び直し（持ち駒同士の受け渡しは用途が無い）
  return piece && handCount(state, side, piece) > 0
    ? { ...session, selection: { kind: 'hand', side, piece } }
    : { ...session, selection: null };
}

/**
 * `rules` のモードの駒台（冒頭の「モード」）。
 *
 * 🔴 **盤の駒を選択中でも駒台へ移さない**——叩いた持ち駒の選択に切り替える（2026-10-19 決定）。
 * 自由編集の「駒台が駒箱の代わり」は出題では指し手にならない操作で、出題画面から漏れていた。
 * 相手の駒台・持っていない駒種・受け皿（`piece` 省略）は何も起きない。
 */
function tapHandByRules(session: StudySession, side: Side, piece?: HandPieceKind): StudySession {
  const state = currentState(session);
  if (side !== state.sideToMove || !piece || handCount(state, side, piece) <= 0) return session;
  const sel = session.selection;
  if (sel?.kind === 'hand' && sel.side === side && sel.piece === piece) {
    return { ...session, selection: null };
  }
  return { ...session, selection: { kind: 'hand', side, piece } };
}

/**
 * 選択中の盤の駒を駒台へ移せるか（＝受け皿の「+」を出してよいか）。
 *
 * 🔴 **玉は移せない**（決定・2026-08-28。レビュー指摘 `OCL-3528F9AD`）。
 * `moveToHand` は**玉だけ持ち駒に入れずに盤から消す**（玉は持ち駒になりえないため）。
 * 駒箱 UI を廃止した今、消えた玉を盤へ戻す手段は undo しか無く、undo 後に別の編集を
 * すれば redo 分が捨てられて**セッション内で玉が永久に失われる**——駒箱廃止の根拠
 * （「駒の総数は元から変えられない」prd/12 §3.2）と矛盾する。
 *
 * 止めてよい理由:
 * - 玉の無い局面は **prd/12 §2.5 の検証（両玉の存在）で弾かれ、そもそも評価できない**。
 *   消せても行き先が無い操作。
 * - 玉を別のマスへ動かしたいだけなら**盤上の移動で足りる**（駒台を経由する必要がない）。
 * - 駒箱を廃止した以上、**戻せない操作を UI に残さない**。
 *
 * ⚠ **玉以外に「駒台へ移すと戻せない駒」は無い。** `moveToHand` が持ち駒に入れないのは
 * `unpromoted(kind) === 'K'` のときだけで、成駒を含む他の駒種はすべて生駒として並ぶ。
 */
export function canPutSelectionOnHand(session: StudySession): boolean {
  // `rules` のモードは駒台へ移さない（{@link tapHandByRules}）
  if (session.mode === 'rules') return false;
  const sel = session.selection;
  if (sel?.kind !== 'square') return false;
  const piece = pieceAt(currentState(session), sel.square);
  return piece !== null && unpromoted(piece.kind) !== 'K';
}

/* ---------- パネルの操作 ---------- */

/** 手番を入れ替える（prd/12 §2.3。手番を問わず評価できる） */
export function toggleTurn(session: StudySession): StudySession {
  return push(session, toggleSideToMove(currentState(session)), null);
}

/**
 * 1 段戻す（◀）。**起点までしか戻らない**（起点で押しても何も起きない）。
 * ⚠ 手順そのものは捨てない——戻したぶんは `redo` でやり直せる。
 */
export function undo(session: StudySession): StudySession {
  if (!canUndo(session)) return { ...session, selection: null };
  return { ...session, cursor: session.cursor - 1, selection: null };
}

/** 戻したぶんを 1 段やり直す（▶） */
export function redo(session: StudySession): StudySession {
  if (!canRedo(session)) return { ...session, selection: null };
  return { ...session, cursor: session.cursor + 1, selection: null };
}

/**
 * 検討の起点まで戻す（≪）。**検討からは抜けない**（手順は残り、▶ でやり直せる）。
 * 棋譜へ戻るのは `resetStudy`（「棋譜に戻る」ボタン）だけ。
 */
export function undoAll(session: StudySession): StudySession {
  if (!canUndo(session)) return { ...session, selection: null };
  return { ...session, cursor: 0, selection: null };
}

/** 検討の最後まで進める（≫） */
export function redoAll(session: StudySession): StudySession {
  if (!canRedo(session)) return { ...session, selection: null };
  return { ...session, cursor: session.steps.length - 1, selection: null };
}

/** 棋譜の局面へ戻す（検討を捨てる） */
export function resetStudy(session: StudySession): StudySession {
  return createStudySession(baseState(session), session.mode);
}

/**
 * 直前の手を成 / 不成で指し直せるか（ボタンの有効・無効）。
 * ⚠ **駒打ちの直後も true**（決定・2026-08-29。{@link togglePromotion}）。
 * false になるのは「検討していない / 直前が編集 / 成れない駒（金・玉）/
 * 元から成っている駒を動かした手」。
 */
export function canTogglePromotion(session: StudySession): boolean {
  return promotionRetry(session) !== null;
}

/**
 * 直前の手の成り / 不成を切り替える（指し直す）。
 *
 * 成れる手は指した直後に盤の上で選ばせる（{@link resolvePromotion}）が、検討盤では**指した後にここでも切り替えられる**
 * （局面を自由に作るため。prd/12 §3.2・2026-10-30）。
 * 段を積み増さず**直前の段を差し替える**（成 / 不成は 1 つの手の 2 つの形なので、
 * undo 2 回で元へ戻る形にすると手順の意味がずれる）。
 *
 * 🔴 **駒打ちの直後も切り替えられる**（決定・2026-08-29）。USI に「成って打つ」表記が
 * 無いのは事実だが、検討盤は**合法性を問わないフル編集**（prd/12 §2.5 / §3.2）で、
 * 「５五に成銀がある局面」はエンジンにも渡せる正当な局面。**打った駒を成らせるのは
 * 局面編集として筋が通る**ので、表記の都合で禁じない。⚠ その段は `faithful: false` に
 * なり、**採点の対象から外れる**（{@link StudyStep.faithful}）。
 */
export function togglePromotion(session: StudySession): StudySession {
  const retry = promotionRetry(session);
  if (!retry) return session;
  // 現在位置の段を差し替える。⚠ その先の redo 分は元の手から続いていたので捨てる
  const steps = session.steps.slice(0, session.cursor);
  steps.push({ state: retry.state, move: retry.move, faithful: retry.faithful });
  return { ...session, steps, cursor: steps.length - 1, selection: null };
}

/** 直前の手が今「成った形」になっているか（ボタンの文言に使う） */
export function isLastMovePromoted(session: StudySession): boolean {
  const move = lastMove(session);
  if (!move) return false;
  const drop = move.match(/^[PLNSGBR]\*([1-9][a-i])$/);
  if (drop) {
    // 駒打ちは USI に成りが書けないので、**盤の駒そのもの**を見る
    const piece = pieceAt(currentState(session), squareOfUsi(drop[1]));
    return piece !== null && unpromoted(piece.kind) !== piece.kind;
  }
  return move.endsWith('+');
}

/** {@link promotionNeedOf} の答え */
export type PromotionNeed = 'choose' | 'must' | 'none';

/**
 * 直前の手の成り方の決まり方（出題 prd/13 §7.1・2026-10-29 決定。検討盤も 2026-10-30 から同じ。prd/12 §3.2）。
 * - `choose`: 成も不成も指せる（任意成り）。盤の上で選ばせる
 * - `must`: 不成だと行き所のない駒になる。選ばせずに成らせる
 * - `none`: 成れない手（打つ手・成りの領域に出入りしない・成れない駒・成駒を動かした）。そのまま指す
 *
 * 🔒 **規則は server の検証と同じ出所**（`shared` の `canPromoteMove` / `mustPromoteMove`）。
 * ⚠ 見るのは**直前の手の盤上の移動**で、今の成り / 不成の形は問わない（`7g7f` と `7g7f+` は同じ答え）。
 * 直前が手でない（起点・編集の段）なら `none`。
 */
export function promotionNeedOf(session: StudySession): PromotionNeed {
  if (session.cursor < 1) return 'none';
  const move = lastMove(session);
  if (!move) return 'none';
  const before = session.steps[session.cursor - 1].state;
  if (!canPromoteMove(before, move)) return 'none';
  return mustPromoteMove(before, move) ? 'must' : 'choose';
}

/**
 * 直前の手を成 / 不成の**指定した形**にする（今その形なら同じオブジェクトを返す）。
 * 盤の上の「成」「不成」の選択と、成らなければいけない手を成らせるのに使う。
 * 切り替えられない手（{@link canTogglePromotion} が false）はそのまま返す
 */
export function withPromotion(session: StudySession, promote: boolean): StudySession {
  return isLastMovePromoted(session) === promote ? session : togglePromotion(session);
}

/**
 * タップの結果（`next`）で盤上の手が 1 つ増えていたら、成り方を決める（冒頭の「指した直後の成り方」）。
 * - 任意成り（{@link promotionNeedOf} が `choose`）: **選択待ち**にする（盤は不成の形のまま）
 * - 成らなければいけない手（`must`）: 聞かずに成らせる
 * - それ以外（打つ手・成れない手・選択だけ変わった・編集の段）: `next` をそのまま返す
 *
 * 🔒 **判定は駒の持ち主の側の敵陣で行う**（`shared` の `canPromoteMove` / `mustPromoteMove` は動かした駒の
 * `side` を見る）。自由編集で相手の駒を動かしても、その駒から見た敵陣で決まる。
 * `before` は叩く前のセッション（取り消したときの戻り先）。
 */
export function resolvePromotion(before: StudySession, next: StudySession): StudySession {
  if (next.cursor !== before.cursor + 1 || lastMove(next) === null) return next;
  switch (promotionNeedOf(next)) {
    case 'choose':
      return { ...next, promotionChoice: { before } };
    case 'must':
      return withPromotion(next, true);
    case 'none':
      return next;
  }
}

/** 成 / 不成の選択待ちか（盤の上に選択肢を出している間） */
export function isChoosingPromotion(session: StudySession): boolean {
  return session.promotionChoice !== null;
}

/** 選択待ちの手を成 / 不成に決める（選択待ちでなければそのまま返す） */
export function choosePromotion(session: StudySession, promote: boolean): StudySession {
  if (!isChoosingPromotion(session)) return session;
  return { ...withPromotion(session, promote), promotionChoice: null };
}

/**
 * 選択待ちの手を取り消す（指す前の局面へ。選択も解く）。選択待ちでなければそのまま返す。
 * ⚠ 指す前のセッションへそのまま戻すので、**指したときに捨てた redo 分も戻る**
 */
export function cancelPromotion(session: StudySession): StudySession {
  if (session.promotionChoice === null) return session;
  return clearSelection(session.promotionChoice.before);
}

/**
 * コントローラー行の ◀ ≪ / ▶ ≫ を押せるか（検討中。prd/12 §3.1）。
 * - 咎め筋の再生中（`replaying`）は押せない（確定の引き金にしない。prd/12 §3.2）
 * - 🔴 **成 / 不成の選択待ちの間は両方押せる**——押したら手送りせずにその手を取り消す（prd/12 §3.2・レビュー `OCL-919E71C1`）。
 *   仮に指した手で redo 分は切れているので、普段の判定のままだと ▶ ≫ が無効になり、取り消しの口にならない
 */
export function historyButtons(
  session: StudySession,
  replaying: boolean,
): { canUndo: boolean; canRedo: boolean } {
  if (!isStudying(session) || replaying) return { canUndo: false, canRedo: false };
  if (isChoosingPromotion(session)) return { canUndo: true, canRedo: true };
  return { canUndo: canUndo(session), canRedo: canRedo(session) };
}

/**
 * 盤の上に出す成 / 不成の選択肢の中身（行き先のマスと、不成の形の駒）。選択待ちでなければ null。
 * 選ぶ前の盤は不成の形で駒が乗っているので、行き先の駒をそのまま「成らない形」として出す
 */
export function promotionChoiceOf(
  session: StudySession,
): { square: SquareRef; side: Side; piece: PieceKind } | null {
  const move = isChoosingPromotion(session) ? lastMove(session) : null;
  if (!move) return null;
  const square = squareOfUsi(move.slice(2, 4));
  const piece = pieceAt(currentState(session), square);
  return piece ? { square, side: piece.side, piece: piece.kind } : null;
}

function promotionRetry(
  session: StudySession,
): { state: BoardState; move: string; faithful: boolean } | null {
  if (session.cursor < 1) return null;
  const last = session.steps[session.cursor];
  const prevStep = session.steps[session.cursor - 1];
  const move = last.move;
  if (!move) return null;
  // `rules` のモードは**成れる手だけ**（打った駒は成らせない。server の検証と同じ出所の `canPromoteMove`）
  if (session.mode === 'rules' && !canPromoteMove(prevStep.state, move)) return null;

  // 駒打ち（`P*5e`）: 前の局面から作り直さず、**盤に乗っている駒の成りを反転する**。
  // ⚠ 打ち直しではないので持ち駒の増減は起きない（局面編集としての成り変え）
  const drop = move.match(/^([PLNSGBR])\*([1-9][a-i])$/);
  if (drop) {
    const to = squareOfUsi(drop[2]);
    const piece = pieceAt(last.state, to);
    if (!piece) return null;
    const nowPromoted = unpromoted(piece.kind) !== piece.kind;
    const next = setPromoted(last.state, to, !nowPromoted);
    // 成れない駒（金）は `setPromoted` が何もしないので、同一性で弾ける
    if (next === last.state) return null;
    // 成らせた段は `move` の適用結果と一致しない → 採点の対象外。戻せば一致に戻る
    return { state: next, move, faithful: isRuleMove(prevStep.state, next, move) };
  }

  if (!/^[1-9][a-i][1-9][a-i]\+?$/.test(move)) return null;

  const promoted = move.endsWith('+');
  const from = squareOfUsi(move.slice(0, 2));
  const to = squareOfUsi(move.slice(2, 4));
  const piece = pieceAt(prevStep.state, from);
  if (!piece) return null;
  // 成れない駒（金・玉）と、元から成っている駒を動かした手は切り替えの対象外
  if (!promoted && !canPromote(piece.kind)) return null;
  if (!promoted && unpromoted(piece.kind) !== piece.kind) return null;

  const moved = movePiece(prevStep.state, from, to, { promote: !promoted });
  const state = advanceTurn(moved, piece.side, prevStep.state);
  const retried = usiMoveOf(from, to, !promoted);
  return { state, move: retried, faithful: isRuleMove(prevStep.state, state, retried) };
}

/**
 * USI の手順をタップ操作としてそのまま流し、セッションを組み立てる。
 *
 * **テストと DEV ギャラリー（`/dev-gallery`）で「検討中の状態」を固定するための入口。**
 * 盤面をハードコードせず、実際のタップと同じ経路（`tapSquare` / `tapHand`）を通すので、
 * 操作モデルを変えたらここも一緒に壊れる（＝嘘をつかない）。
 */
export function applyStudyMoves(
  base: BoardState,
  moves: string[],
  mode: StudyMode = 'free',
): StudySession {
  let session = createStudySession(base, mode);
  for (const move of moves) {
    const drop = move.match(/^([PLNSGBR])\*([1-9][a-i])$/);
    if (drop) {
      session = tapHand(
        session,
        currentState(session).sideToMove,
        drop[1] as HandPieceKind,
      );
      session = tapSquare(session, squareOfUsi(drop[2]));
      continue;
    }
    session = tapSquare(session, squareOfUsi(move.slice(0, 2)));
    session = tapSquare(session, squareOfUsi(move.slice(2, 4)));
    if (move.endsWith('+')) session = togglePromotion(session);
  }
  return session;
}

/* ---------- 咎め筋（PV）の確定 ---------- */

/**
 * 選択だけを解く（局面・手順は動かさない）。
 *
 * ⚠ **咎め筋の再生を始めるときに使う**（prd/12 §3.2）。選択は**検討局面の座標**を指して
 * いるので、プレビュー局面をそのまま表示すると**別の駒の上にハイライトが残る**。
 * 選択が無ければ同じオブジェクトを返す（無駄な再描画を作らない）。
 */
export function clearSelection(session: StudySession): StudySession {
  return session.selection === null ? session : { ...session, selection: null };
}


/**
 * 咎め筋（PV）の先頭 `depth` 手を手順へ積んだセッションを返す（prd/12 §3.2・決定 2026-09-01）。
 *
 * 🔴 **再生中の表示局面もこれで作る。** 表示と確定を同じ関数から導くので、
 * 「見ていた局面を確定する」が構造的に嘘にならない——別々に計算するとずれる。
 *
 * 🔴 **1 手 1 段で積む**（まとめて 1 段にしない）。{@link StudyStep.move} は「この局面に
 * 至った盤上の手」1 本という契約で、直前手の強調・成 / 不成の指し直し・採点の 3 つが
 * ここにぶら下がっている。N 手を畳むと `move` に入れる値が無くなり、
 * 「◀ は 1 手戻す」（prd/12 §3.1）とも食い違う。**◀ で 1 手ずつ読み筋を戻れる。**
 *
 * 🔒 **適用は `applyMove`**（`movePiece` + `advanceTurn` ではない）。再生の表示が使ってきた
 * 適用器と同じでなければ意味が無い。成りの手（`7g7f+`）も 1 回で処理できるので
 * {@link togglePromotion} の呼び直しは要らない。⚠ 駒を取れば持ち駒に入る。
 *
 * 🔒 **`push` は経由せず直接積む。** `push` は「局面が変わらなければ段を積まない」ので、
 * 万一 `applyMove` が同一参照を返すと**段数が `depth` とずれ、確定手数と再生手数が食い違う**。
 *
 * ⚠ **戻した先で確定したら redo 分は捨てる**（`cursor` までで切る。prd/12 §3.2 の既存規則）。
 * 何も積まないとき（`depth <= 0` / PV が空）は**同じオブジェクトを返す**。
 */
export function commitReplay(
  session: StudySession,
  pv: readonly string[],
  depth: number,
): StudySession {
  const n = Math.min(depth, pv.length);
  if (n <= 0) return session;
  const steps = session.steps.slice(0, session.cursor + 1);
  let state = steps[steps.length - 1].state;
  for (let i = 0; i < n; i++) {
    state = applyMove(state, pv[i]);
    // `state` は `move` を適用した結果そのものなので `faithful`（採点の対象になりうる）
    steps.push({ state, move: pv[i], faithful: true });
  }
  return { ...session, steps, cursor: steps.length - 1, selection: null };
}

/* ---------- 評価の送り先 ---------- */

/**
 * 評価の送り先。`sfen` と `move` がそのまま `POST /api/positions/evaluate` の body になる。
 *
 * 🔴 **基点（`from`）も一緒に返す**（レビュー指摘 `OCL-753E7A28`）。送る SFEN の元になった
 * 局面は、**クライアント検証にも結果の保存（咎め筋の再生の基点）にも要る**。呼び出し側で
 * 別に計算すると、`cursor` が末尾に無いとき（undo して redo 分が残っているとき）に
 * 簡単にずれる——実際、cursor 方式へ変えたときに名指し評価の基点だけが配列末尾基準の
 * まま取り残されていた。**送信対象と基点は 1 つの関数から導出する。**
 */
export interface EvalTarget {
  /** 送る局面（正規化 SFEN） */
  sfen: string;
  /** 名指し評価の対象手（局面評価は null）。⚠ web からは常に null（prd/12 §3.2） */
  move: string | null;
  /** `sfen` の元になった局面そのもの。検証と PV 再生の基点 */
  from: BoardState;
}

/** 「評価する」の主の送り先: 現在の検討局面をそのまま送る */
export function positionEvalTarget(session: StudySession): EvalTarget {
  const from = currentState(session);
  return { sfen: positionSfen(from), move: null, from };
}

/**
 * 直前の手を採点するための、**1 手前の局面の局面評価ターゲット**（prd/12 §3.2・決定 2026-08-29）。
 *
 * 🔴 **名指し評価（`go searchmoves`）は web からは使わない。** 返る数字は「その手を指した
 * 後の局面の評価の符号反転」と同じで、局面評価が候補手 3 本を返すぶん上位互換だった。
 * 代わりに **1 手前の局面を普通に評価**し、rank 1（最善）と、指した手の評価値
 * （現局面の評価の符号反転）を突き合わせて損失を出す。
 * ⚠ 名指し評価は API には残る——盤に指さずに手を指定できるのは MCP の用途（prd/12 §4）。
 *
 * ⚠ 送る `move` は **null**（局面評価）。基点は **`cursor` の 1 つ手前**で、配列の末尾ではない
 * （undo して redo 分が残っていると末尾は「まだやり直していない先の局面」になる。
 * レビュー指摘 `OCL-753E7A28`）。
 * 🔒 **採点対象の手も同じ関数から返す**——別に数え直すと局面と手がずれる。
 *
 * 直前の段が編集（持ち駒・手番）なら採点できないので null を返す。
 */
export function lastMoveGradeTarget(session: StudySession): LastMoveGradeTarget | null {
  if (session.cursor < 1) return null;
  const move = lastMove(session);
  if (!move) return null;
  // 🔒 **`move` の適用結果と局面が一致する段だけ採点する**（{@link StudyStep.faithful}）。
  //    打った駒を成らせた段は一致しないので、最善との比較が嘘になる
  if (!session.steps[session.cursor].faithful) return null;
  const from = session.steps[session.cursor - 1].state;
  return { target: { sfen: positionSfen(from), move: null, from }, move };
}

/** {@link lastMoveGradeTarget} の戻り値。送り先と採点対象の手を 1 つにまとめる */
export interface LastMoveGradeTarget {
  /** 1 手前の局面の局面評価（`move` は null） */
  target: EvalTarget;
  /** 採点する直前の手（USI） */
  move: string;
}
