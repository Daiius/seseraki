import { useState, type ReactNode } from 'react';
import type { NavAction } from '../lib/keyboardNav';
import type { NavVia } from '../lib/boardNav';
import { useNavKeys } from '../lib/useNavKeys';
import {
  DEFAULT_THRESHOLDS,
  type BoardState,
  type HandPieceKind,
  type Side,
  type Thresholds,
} from 'shared';
import { BoardWithHands, pickerOf } from './BoardGrid';
import { EvalResultView, type Replay } from './StudyEvalResult';
import { StudyPanel } from './StudyPanel';
import { moveDestination } from '../lib/usi';
import {
  canTogglePromotion,
  createStudySession,
  currentState,
  isChoosingPromotion,
  isLastMovePromoted,
  lastMove,
  lastMoveGradeTarget,
  type StudySession,
} from '../lib/study';
import {
  createShell,
  shellAfterBase,
  shellCanNav,
  shellStudying,
  shellTrayShown,
  shownOf,
  stepShell,
  STUDY_POLICY,
  type ShellContext,
  type ShellEvent,
} from '../lib/boardShell';
import type { EvalState } from '../lib/positionEval';
import { useStudyEval } from '../lib/useStudyEval';

/**
 * 検討中にコントローラー行（◀ ▶ ≪ ≫ / スライダー）へ割り当てる操作。
 * `studying` が false のときは棋譜の手送りのまま——切り替えは呼び出し側が行う。
 *
 * 🔴 **「評価する」も含む**（決定・2026-09-01）。以前は検討中だけ操作パネルに出す
 * ボタンだったが、コントローラー行の 7 つ目として常設した——棋譜再生中・棋譜側の
 * 読み筋（分岐）を辿っている最中でも押せる（局面さえあれば評価は意味を持つため。
 * prd/12 §3.2）。**検討中かの出所を 1 つに保つのと同じ理由で、評価の状態も
 * `BoardControls` に別に持たせず、ここから渡す。**
 */
export interface StudyControls {
  /** 検討中か（バッジと、コントローラー行の意味の切り替え） */
  studying: boolean;
  /** 「評価する」の読み筋を再生中か（スライダーも止める） */
  replaying: boolean;
  /**
   * 盤のボタン（◀ ▶ ≪ ≫）の手送り。キーと同じ振り分け（`lib/boardNav.ts` の `routeNav`）: 選択待ちなら取り消し、
   * 再生中は何もしない、検討中は undo / redo、それ以外は盤の持ち主の手送り（棋譜詳細は本筋。決定・2026-12-11）
   */
  nav: (action: NavAction) => void;
  /** そのボタンを押して何かが起きるか（押せないボタンは disabled） */
  canNav: (action: NavAction) => boolean;
  /**
   * 評価する。盤に出ている局面（棋譜再生中ならその局面・棋譜側の読み筋を辿っている
   * 最中ならその分岐先・検討中なら検討局面）をエンジンに評価させる。
   * ⚠ **押しても検討モードには入らない**（手順を積まないので `studying` は立たない）。
   * 咎め筋（PV）を再生中に押したときだけ、その読み筋を手順へ確定してから評価する
   * （既存の `run()` の挙動そのまま）。
   */
  evaluate: () => void;
  /** 評価要求が実行中か（ボタンをスピナーへ差し替えて disabled にするための状態） */
  evaluating: boolean;
  /**
   * 直前の手の採点対象があるか（`lastMoveGradeTarget` が非 null）。
   * ⚠ 検討中でカーソルが起点より進んでいるときだけ true になる——棋譜再生中は
   * 常に false（採点は出さない。prd/12 §3.2「棋譜側では直前の手の採点を出さない」）。
   */
  grading: boolean;
  /**
   * 成 / 不成の選択待ちか（prd/12 §3.2）。🔴 **この間はコントローラー行のどのボタンも、操作せずにその手を取り消す**
   * （レビュー `OCL-919E71C1`）。◀ ▶ ≪ ≫・評価するは上の各操作が自前で振り替えるので、ここを見るのは盤面反転だけ
   */
  choosing: boolean;
  /** 選択待ちの手を取り消す（指す前の局面へ） */
  cancelChoice: () => void;
}

/**
 * 検討していないときの手送り（棋譜の手送り・出題の手順の再生）。盤の持ち主が渡す。
 * ボタンとキーのどちらからも、`StudyBoard` が `routeNav` を通してここへ流す
 */
export interface BaseNav {
  /** その手送りで何かが動くか。`via` は盤のボタンかキーか（棋譜詳細は分岐中だけ意味が違う。`lib/boardNav.ts`） */
  can: (action: NavAction, via: NavVia) => boolean;
  go: (action: NavAction, via: NavVia) => void;
}

export interface StudyBoardProps {
  /** 棋譜側が表示している局面 */
  baseState: BoardState;
  /**
   * 棋譜側の表示局面を表す鍵。**これが変わったら検討を作り直す**。
   *
   * ⚠ 検討中は手送りができない（コントローラーは undo / redo になる）ので、
   * 通常これが変わるのは検討を始める前だけ。棋譜そのものが差し替わったときの保険でもある。
   *
   * 🔴 **`baseState` の同一性では判定できない。** 分岐（読み筋）を辿っている間の局面は
   * `applyMove` でレンダーごとに作り直されるため、参照比較だと**毎レンダー破棄**になり
   * 描画が止まらなくなる。手数・分岐位置という「どこを見ているか」を鍵にする。
   */
  baseKey: string;
  /** 棋譜側の直前手の移動先。検討を始めるまでの強調に使う */
  baseLastMoveTo: [number, number] | null;
  flipped: boolean;
  sente?: string | null;
  gote?: string | null;
  /**
   * 情報行 + コントローラー行（盤とパネルの間に置く）。
   * **検討の操作（`StudyControls`）を受け取る関数**にしてある——検討中は
   * コントローラー行の意味が undo / redo に変わるため（prd/12 §3.1）。
   */
  children?: (controls: StudyControls) => ReactNode;
  /** 検討していないときの手送り（ボタンとキー）。省略すると何もしない */
  baseNav?: BaseNav;
  /**
   * これが変わったら、検討中でも検討を捨てて作り直す（出題の解答後に手順を叩いた。prd/13 §7.12）。
   * `baseKey` の変化では、検討中は捨てない（`shouldRecreateStudy`）
   */
  discardKey?: string;
  /**
   * 盤 + `children` + 操作パネルを**1 つの要素にまとめる**ためのクラス。
   * 呼び出し側がスクロール追従（`sticky`）のグループを作るために渡す。
   * 省略すると余計な要素を挟まない（`/dev-gallery` はそのまま）。
   */
  groupClassName?: string;
  /**
   * 操作パネルより**下**（＝ `groupClassName` のグループの外）に置く領域。
   *
   * 🔒 **検討中かどうかで出し分けたいものはここへ渡す**（prd/12 §3.1・決定 2026-08-29）。
   * 検討状態はこのコンポーネントが持つので、`children` と同じく `StudyControls` を渡す形にして
   * **検討中かの出所を 1 つに保つ**——呼び出し側に同じ状態をもう 1 つ持たせない。
   * （候補手一覧・評価値グラフはスクロール領域にあるので `children` の位置には置けない）
   */
  footer?: (controls: StudyControls) => ReactNode;
  /**
   * 悪手判定の閾値（prd/05 §2.5）。**直前の手の採点の色分けに使う**（prd/12 §3.2）。
   *
   * 🔒 **棋譜側の悪手マーカーと同じ供給元を使う**（`useThresholds` → `ShogiBoard` → ここ）。
   * 1 つの画面に「損失」の基準が 2 つあると、棋譜のグラフでは無印の損失が検討盤では
   * 警告色になる、という食い違いが起きる。
   * ⚠ 省略時は既定値（`/dev-gallery` のように供給元が無い文脈でも壊れず動く）。
   */
  thresholds?: Thresholds;
  /**
   * DEV ギャラリー用の初期状態（`/dev-gallery`）。通常の閲覧では渡さない。
   * 表示を固定して幅ごとの見え方を撮るための入口で、`ShogiBoard` の
   * `initialMoveIndex` と同じ趣旨。
   */
  initialSession?: StudySession;
  initialEval?: EvalState;
  /** 操作パネルの「戻る」の名前（既定は「棋譜に戻る」。出題の解答後は「手順に戻る」。prd/13 §7.12） */
  resetLabel?: string;
  /**
   * 盤と駒台の器のクラス（`BoardWithHands` の `className` / `boardClassName`）。省けば棋譜詳細の並べ方。
   * 出題の解答後は、解く前の盤と同じ並べ方を渡す（解いた瞬間に盤が動かないように）
   */
  boardLayout?: { className?: string; boardClassName?: string };
}

/**
 * 検討盤（prd/12 §3）。
 *
 * 🔴 **「検討モード」というモードは無い。** 棋譜詳細の盤がそのまま検討盤で、
 * **駒を動かした時点で検討が始まる**（それまでの見た目は今までと同じ）。
 *
 * ## 置き場所と状態の持ち方（設計判断）
 *
 * 棋譜側の手数（`moveIndex`）は `ShogiBoard` の内部 state のまま**動かさない**。
 * ここが受け取るのは「棋譜側が今表示している局面」（`baseState`）だけで、
 * **それが変わったら検討を作り直す**。`moveIndex` を持ち上げると `ShogiBoard` の
 * 分岐再生・グラフ連動まで一緒に動かすことになり、範囲が UI 全体の作り直しになるため。
 *
 * ## 検討中はコントローラー行が検討の操作になる（決定・2026-08-28）
 *
 * 🔴 **かつての「検討中に手送りしたら検討を破棄する」は撤回された**（prd/12 §3.1）。
 * 検討中は ◀ ▶ が undo / redo、≪ ≫ が起点 / 最後へ、スライダーは無効になる。
 * 検討を抜けるのは「棋譜に戻る」を押したときだけ。
 *
 * そのため**コントローラー行の意味を切り替えるのはここ**（検討状態を持つ側）にある:
 *
 * - 情報行・コントローラー行は `children` を**関数**で受け取り（`StudyControls` を渡す）、
 *   `ShogiBoard` 側がボタンの割り当てを切り替える。
 * - キーボードの `←` `→` `Home` `End` も**この 1 か所**で受ける（`keyboardNav`）。
 *   window のリスナを 2 つに割ると、どちらが先に走るかで挙動が決まってしまう。
 *
 * ## レイアウトを動かさないための構造（prd/05 §2.1 / PR #105 の教訓）
 *
 * 操作パネルは**コントローラー行より下**に出す。盤のすぐ下に挿すと、駒を動かした瞬間に
 * ◀ ▶ が下へずれて**連打中に指の下の要素が入れ替わる**。そのため情報行・コントローラー行を
 * `children` として受け取り、盤とパネルの間に挟んで描く。
 */
export function StudyBoard({
  baseState,
  baseKey,
  baseLastMoveTo,
  flipped,
  sente,
  gote,
  children,
  baseNav,
  discardKey = '',
  groupClassName,
  footer,
  thresholds = DEFAULT_THRESHOLDS,
  initialSession,
  initialEval,
  resetLabel,
  boardLayout = { className: 'flex flex-col gap-1 max-w-fit mx-auto md:mx-0', boardClassName: 'w-fit no-tap-select' },
}: StudyBoardProps) {
  const keys = { baseKey, discardKey };
  const [shell, setShell] = useState(() => createShell(initialSession ?? createStudySession(baseState), keys));
  /** 評価の要求と結果（走っている要求の番人も持つ。`lib/useStudyEval.ts`） */
  const studyEval = useStudyEval(initialEval);
  const { evalState } = studyEval;

  // 🔴 **起点が変わったら検討を捨てる**（= 手送りされた。prd/12 §3.1）。確認ダイアログは出さない（連打を妨げないため・
  // 検討は元々保存しない）。レンダー中に捨てるのは「props が変わったら state を作り直す」定石で、effect でやると
  // **1 フレームだけ古い検討局面が見える**ため。🔴 検討中は起点の変化では捨てない（`shellAfterBase`。決定・2026-12-10）。
  // 🔴 **走っている要求もこの場で捨てる**（effect の後片付けに任せると、捨てた後・effect の前に届いた応答が新しい起点の
  // 画面へ出る。レビュー指摘 `OCL-AED22F46` と同じ穴）
  const rebuilt = shellAfterBase(shell, keys, STUDY_POLICY, () => createStudySession(baseState));
  if (rebuilt !== null) {
    setShell(rebuilt);
    studyEval.reset();
  }

  const { session, replay } = shell;
  const replayPv =
    replay !== null && evalState.kind === 'done'
      ? evalState.candidates[replay.candidate]?.pv ?? []
      : [];
  const ctx: ShellContext = { replayPv, baseCan: (action, via) => baseNav?.can(action, via) ?? false };
  /** 盤に出すセッション（読み筋の再生中は確定前の見せ方。`shownOf`） */
  const shown = shownOf(shell, STUDY_POLICY, ctx);
  const studying = shellStudying(shell, STUDY_POLICY);
  const replaying = replay !== null;
  const choosing = isChoosingPromotion(session);
  /** 盤に出す局面（＝再生中はプレビュー、そうでなければ現在の検討局面） */
  const state = currentState(shown);
  const displayLastMoveTo =
    studying || replaying
      ? moveDestination(lastMove(shown) ?? '')
      : baseLastMoveTo;
  const gradeTarget = lastMoveGradeTarget(shown);
  const selection = shown.selection;

  /**
   * 検討盤を進める**唯一の口**（盤・駒台・成 / 不成・手送り・棋譜に戻る・手番・成りの切り替え・再生・評価）。
   * 状態遷移は `lib/boardShell.ts` の `stepShell`。ここは依頼（持ち主の手送り・評価の取り消し・評価）を実行するだけ。
   * 🔒 **`run()` の中身には触らない**（レビュー指摘 `OCL-AED22F46` / `OCL-BE4CEA52` / `OCL-17AFF653` の集積地。
   * 決定・2026-09-01。`lib/useStudyEval.ts`）。変えるのは「呼べる場所」だけ
   */
  const dispatch = (ev: ShellEvent) => {
    const step = stepShell(shell, ev, ctx, STUDY_POLICY);
    if (step.state !== shell) setShell(step.state);
    for (const effect of step.effects) {
      switch (effect.k) {
        case 'base':
          baseNav?.go(effect.action, effect.via);
          break;
        case 'positionChanged':
          studyEval.positionChanged();
          break;
        case 'evaluate':
          void studyEval.run(effect.session);
          break;
        case 'submit':
          // 検討盤は判定に送らない（`STUDY_POLICY`）
          break;
      }
    }
  };
  const cancelChoice = () => dispatch({ k: 'cancelChoice' });

  const controls: StudyControls = {
    studying,
    replaying,
    nav: (action) => dispatch({ k: 'nav', input: action, via: 'button' }),
    canNav: (action) => shellCanNav(shell, STUDY_POLICY, ctx, action),
    choosing,
    cancelChoice,
    evaluate: () => dispatch({ k: 'evaluate' }),
    evaluating: evalState.kind === 'loading',
    grading: gradeTarget !== null,
  };

  /**
   * キーボード操作（prd/05 §2.1 / prd/12 §3.1）。🔒 **window のリスナはここ 1 本に集める。**
   * 2 つに割ると、検討中にどちらが先に走るかで挙動が決まってしまう。振り分けはボタンと同じ（`routeNav`）で、
   * 棋譜の分岐中だけキーは分岐の中を動く（`via: 'key'`。決定・2026-12-11）
   */
  useNavKeys(true, (input) => {
    const step = stepShell(shell, { k: 'nav', input, via: 'key' }, ctx, STUDY_POLICY);
    dispatch({ k: 'nav', input, via: 'key' });
    return step.state !== shell || step.effects.length > 0;
  });

  /**
   * 持ち駒を叩く口（prd/12 §3.2）。**盤上の駒と同じ 2 段選択**——持ち駒を選んでから盤のマスを叩けば打てる。
   * 先手・後手どちらの持ち駒からも打てる（フル編集）が、**手番側の駒を打ったときだけ手番が進む**（`study.ts` の `advanceTurn`）。
   * ⚠ 再生中も渡す（触れば確定する）。盤のマスと同じ扱い。
   */
  const handClick = (side: Side) => (kind: HandPieceKind) => dispatch({ k: 'hand', side, kind });

  /**
   * 駒台の受け皿（「+」ボタン）。**盤の駒を選んでいる間だけ**渡す（prd/12 §3.2）。渡さなければボタン自体が描かれないので、
   * 見えることと押せることが 1 つの条件で決まる。🔴 これが駒箱の代わり（盤から抜いた駒の退避先）。
   * 🔴 **玉を選んでいるときは出さない**（`canPutSelectionOnHand`。レビュー指摘 `OCL-3528F9AD`）
   */
  const trayClick = (side: Side) =>
    shellTrayShown(shell, STUDY_POLICY, ctx) ? () => dispatch({ k: 'tray', side }) : undefined;

  /*
    盤 + 情報行 / コントローラー行（`children`）+ 操作パネル。**この 3 つで 1 グループ**で、
    呼び出し側は `groupClassName` で `sticky` にする。`footer` はこのグループの外（下）に出る
    ので、スクロールしていく領域（候補手・評価値グラフ）を置ける。
  */
  const group = (
    <>
      <BoardWithHands
        className={boardLayout.className}
        boardClassName={boardLayout.boardClassName}
        state={state}
        flipped={flipped}
        lastMoveTo={displayLastMoveTo}
        names={{ sente, gote }}
        selection={selection}
        onSquareClick={(square) => dispatch({ k: 'square', square })}
        promotionChoice={pickerOf(session, (promote) => dispatch({ k: 'choose', promote }), cancelChoice)}
        onHandPieceClick={handClick}
        onTrayClick={trayClick}
      />

      {children?.(controls)}

      {/*
        操作パネル（段階的開示）。**駒を動かすまで出さない**ので、それまでの画面は
        今までと変わらない。コントローラー行より下にあるので、出ても ◀ ▶ は動かない
      */}
      {studying && (
        <StudyPanel
          replaying={replaying}
          sideToMove={state.sideToMove}
          canTogglePromotion={canTogglePromotion(shown)}
          lastMovePromoted={isLastMovePromoted(shown)}
          onReset={() => dispatch({ k: 'reset' })}
          resetLabel={resetLabel}
          onToggleTurn={() => dispatch({ k: 'toggleTurn' })}
          onTogglePromotion={() => dispatch({ k: 'togglePromotion' })}
        />
      )}
    </>
  );

  return (
    <>
      {groupClassName ? <div className={groupClassName}>{group}</div> : group}
      {/*
        🔴 **評価結果は sticky グループの外**（prd/12 §3.1・決定 2026-08-29）。
        結果まで固定すると、390×900 の実測で**グループの高さが 1077px**（ビューポート 900px）に
        なり、**下端が画面に入らない＝その下の評価値グラフに事実上たどり着けない**。
        固定する価値があるのは**盤と、盤を動かす操作**であって、結果の読み物ではない。
        外へ出すと「盤を上端に見ながらスクロールして読み筋を再生する」使い方はむしろ成立しやすい。

        🔒 これで**結果の高さが変わっても盤・コントローラー行・操作ボタン行は動かない**
        （prd/05 §2.1）。`stale` / `loading` / `invalid` / `busy` も同じ場所に出る。
        ⚠ `idle`（まだ一度も評価していない）のときは器ごと出さない（余白を作らない）。

        🔴 **`studying` を条件から外した**（決定・2026-09-01）。「評価する」がコントローラー行の
        7 つ目として常設され、棋譜再生中・棋譜側の読み筋を辿っている最中でも押せるようになったため、
        結果もその状態のまま出す。**棋譜側の候補手一覧（`ShogiBoard` の footer）はこれとは別物**
        で、隠したり置き換えたりしない——分岐の再生操作子がそちら側にあるため
        （`EvalResultView` に「この局面の評価」の見出しを足して、どちらの一覧の話か読めるようにする）。
      */}
      {evalState.kind !== 'idle' && (
        <div className="max-w-3xl pt-3 no-tap-select">
          <EvalResultView
            evalState={evalState}
            replay={replay}
            onReplay={(next) => dispatch({ k: 'replay', replay: next })}
            thresholds={thresholds}
          />
        </div>
      )}
      {footer?.(controls)}
    </>
  );
}
