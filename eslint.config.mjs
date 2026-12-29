// ESLint config for the frontend in src/web/js. The files are classic <script>s sharing one global
// scope (see util.js), so names defined in one file and used in another are listed here.
import js from "@eslint/js";
import globals from "globals";

const shared = (names) => Object.fromEntries(names.map((n) => [n, "readonly"]));

const BOARD = ["resolveNagBadge", "SoundFX", "ChessBoardWidget"];
const UTIL = [
  "API_TOKEN", "SCID_REMOTE", "xpMoveNo", "evalText", "evalWinningChances", "localUiScale", "reloadForNewKey", "openLichessUrl", "NEW_PER_DAY_MAX", "DEFAULT_MARKER_PATTERN", "ICONS", "BOARD_PALETTES", "apiGet", "apiPost",
  "WIN_PCT_K", "RESULT_POINTS", "ENGINE_RESULT_KINDS",
  "formatDueLive", "parseIssueTitle", "escapeHtml", "formatTimestamp", "formatRelativeTime", "getMainlineChild",
  "getSidelines", "classifySideline", "getNodeAtPly", "extractTrapNote", "indexTree", "mixinMethods", "paneSplits",
  "FAMILY_FILTER_PREFIX", "openingFamily", "familyKey", "chapterTitle", "familyFilterValue",
  "parseFamilyFilter", "scaleColor", "TILE_STOPS", "memoryColor", "memoryColors", "stripBackground", "progBarHtml", "gridCellWidth",
  "RECALL_STOPS", "gameScoreColor", "itemInChapterFilter", "MISTAKES_LABEL",
  "dcAccClass", "dcScoreClass", "dcLapseClass", "dcStabClass", "formatStability", "dcRecallClass",
  "BOOK_KINDS", "many", "moveListHtml", "evalGraphDraw", "evalGraphPlyAt", "EnginePanel", "gvDate", "gvKeep", "gvKept", "gvResult", "gvPasses", "gvTagName", "XP_BANDS", "XP_ERAS", "xpResults", "xpSum", "xpCount", "xpBar", "xpBarHud", "ratingsText", "recentPipsHtml", "encodeHud", "hudAttrs", "setHud", "memoryHud", "initHoverHud",
];

export default [
  js.configs.recommended,
  {
    files: ["src/web/js/**/*.js"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "script",
      globals: { ...globals.browser, ...shared(BOARD), ...shared(UTIL), FirzanApp: "readonly" },
    },
    rules: {
      // Top-level names are shared with the other files, so only flag unused locals
      "no-unused-vars": ["error", { vars: "local", args: "none", caughtErrors: "none" }],
      // Best-effort settings saves deliberately ignore failures
      "no-empty": ["error", { allowEmptyCatch: true }],
      // The shared names above are declared as globals and also defined by their own file
      "no-redeclare": ["error", { builtinGlobals: false }],
    },
  },
  {
    // Browser tests (Node). Callbacks passed to page.evaluate run in the app page.
    files: ["tests/e2e/**/*.mjs", "*.config.mjs"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: { ...globals.node, ...globals.browser, getMainlineChild: "readonly", getNodeAtPly: "readonly", openingFamily: "readonly", apiPost: "readonly", gvPasses: "readonly", gvTagName: "readonly",
        memoryColor: "readonly", memoryColors: "readonly", stripBackground: "readonly", formatStability: "readonly" },
    },
  },
];
