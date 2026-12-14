/**
 * @file modern-prettify.js
 * @description Client-side syntax highlighter for the course materials (Kotlin first, also Java, C++,
 * Python, TOML and XML).
 *
 * Kotlin is colored the way Android Studio colors it in its default editor scheme: what gets a color
 * (keywords, function declarations, properties, named arguments, composable calls, string templates,
 * mutable variables...) follows Android Studio, the colors themselves come from the course palette
 * (`.tok-*` rules in `codelab-soft-brutalism.css`).
 *
 * The code is split into tokens by a small lexer (strings with `$x` / `${...}` templates, nested
 * comments, KDoc, annotations, labels) and every identifier is classified from its neighbours
 * (`fun name`, `val name`, `name(`, `.name`, `name =` inside a call...).
 *
 * Public API (also for content added after start-up):
 *   - `window.prettyPrintOne(html, language)`: takes HTML-escaped code (the innerHTML of `<code>`),
 *     returns highlighted HTML. Without a language the block is highlighted only if it looks like Kotlin.
 *   - `window.highlightCode(text, language)`: the same for raw (not escaped) code.
 *
 * It also observes DOM mutations to format step numbers in `h2.step-title` headings
 * (e.g. converting `"1. "` to `<span class="step-number">1.</span>`).
 */

(function () {
  'use strict';

  /* ------------------------------------------------------------------------
     Helpers
     ------------------------------------------------------------------------ */

  function decodeHtml(value) {
    const textarea = document.createElement('textarea');
    textarea.innerHTML = value;
    return textarea.value;
  }

  function escapeHtml(value) {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function span(className, value) {
    return `<span class="${className.split(' ').map(name => 'tok-' + name).join(' ')}">${escapeHtml(value)}</span>`;
  }

  function words(list) {
    return new Set(list.split(/\s+/).filter(Boolean));
  }

  const IDENT_START = /[\p{L}_]/u;
  const IDENT_PART = /[\p{L}\p{N}_]/u;
  const ALL_CAPS = /^[A-Z][A-Z0-9_]*[A-Z0-9]$/; // at least two characters: LOW, MAX_LENGTH (single "T" is a type)
  const CAPITALIZED = /^[A-Z]/;

  /* ------------------------------------------------------------------------
     Lexer (shared by Kotlin, Java, C++ and Python)
     Token: { t: type, v: text }. Types: ws, comment, doc, str, esc, tpl, num, ann, label, id, op, pre.
     ------------------------------------------------------------------------ */

  const OPERATORS = ['..<', '===', '!==', '?.', '?:', '::', '->', '==', '!=', '<=', '>=', '&&', '||',
    '++', '--', '+=', '-=', '*=', '/=', '%=', '..', '!!', '<<', '**', '//'];

  function lex(source, language) {
    const tokens = [];
    const kotlin = language === 'kotlin';
    const python = language === 'python';
    const cpp = language === 'cpp';
    let pos = 0;

    const push = (t, v) => { if (v) tokens.push({ t, v }); };
    const atLineStart = () => {
      for (let i = tokens.length - 1; i >= 0; i -= 1) {
        if (tokens[i].t !== 'ws') return false;
        if (tokens[i].v.includes('\n')) return true;
      }
      return true;
    };

    // Reads a string literal starting at `pos`; Kotlin strings get `$name` / `${...}` templates.
    function readString(quote, raw, formatted) {
      let text = quote;
      pos += quote.length;
      while (pos < source.length) {
        const ch = source[pos];
        if (source.startsWith(quote, pos)) {
          if (raw && quote === '"""') { // a raw string may end with more quotes: """a""""
            while (source[pos + 3] === '"') { text += '"'; pos += 1; }
          }
          text += quote;
          pos += quote.length;
          break;
        }
        if (!raw && ch === '\n' && quote.length === 1) break; // unterminated: stop at line end
        if (ch === '\\' && !raw) {
          push('str', text); text = '';
          const escape = source.slice(pos).match(/^\\(?:u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/)[0];
          push('esc', escape);
          pos += escape.length;
          continue;
        }
        if (formatted && ch === '{') {
          if (source[pos + 1] === '{') { text += '{{'; pos += 2; continue; }
          push('str', text); text = '';
          push('tpl', '{');
          pos += 1;
          readCode(true);
          if (source[pos] === '}') { push('tpl', '}'); pos += 1; }
          continue;
        }
        if (kotlin && ch === '$' && source[pos + 1] === '{') {
          push('str', text); text = '';
          push('tpl', '${');
          pos += 2;
          readCode(true);
          if (source[pos] === '}') { push('tpl', '}'); pos += 1; }
          continue;
        }
        if (kotlin && ch === '$' && IDENT_START.test(source[pos + 1] || '')) {
          push('str', text); text = '';
          push('tpl', '$');
          pos += 1;
          let name = '';
          while (pos < source.length && IDENT_PART.test(source[pos])) { name += source[pos]; pos += 1; }
          push('id', name);
          continue;
        }
        text += ch;
        pos += 1;
      }
      push('str', text);
    }

    // Reads code until the end (or until the "}" closing a `${...}` template when `inTemplate`).
    function readCode(inTemplate) {
      let depth = 0;
      while (pos < source.length) {
        const rest = source.slice(pos, pos + 3);
        const ch = source[pos];
        let m;

        if (inTemplate && ch === '}' && depth === 0) return;
        if (/\s/.test(ch)) {
          m = source.slice(pos).match(/^\s+/)[0];
          push('ws', m); pos += m.length; continue;
        }
        // Comments
        if (python ? ch === '#' : rest.startsWith('//')) {
          const end = source.indexOf('\n', pos);
          m = end < 0 ? source.slice(pos) : source.slice(pos, end);
          push('comment', m); pos += m.length; continue;
        }
        if (!python && rest.startsWith('/*')) {
          let level = 0;
          let i = pos;
          while (i < source.length) {
            if (source.startsWith('/*', i)) { level += kotlin || i === pos ? 1 : 0; i += 2; continue; }
            if (source.startsWith('*/', i)) { level -= 1; i += 2; if (level === 0) break; continue; }
            i += 1;
          }
          m = source.slice(pos, i);
          push(/^\/\*\*(?!\/)/.test(m) ? 'doc' : 'comment', m); pos = i; continue;
        }
        // C++ preprocessor line: "#include <iostream>"
        if (cpp && ch === '#' && atLineStart()) {
          m = source.slice(pos).match(/^#\s*\w+/)[0];
          push('pre', m); pos += m.length;
          const header = source.slice(pos).match(/^(\s*)(<[^>\n]*>)/);
          if (header) { push('ws', header[1]); push('str', header[2]); pos += header[0].length; }
          continue;
        }
        // Strings
        if (python && /^[rRbBfFuU]{0,2}("""|'''|"|')/.test(source.slice(pos, pos + 5)) && /[rRbBfFuU"']/.test(ch)) {
          const prefix = source.slice(pos).match(/^[rRbBfFuU]{0,2}(?=["'])/);
          if (prefix) {
            const quote = source.slice(pos + prefix[0].length).match(/^("""|'''|"|')/)[0];
            push('str', prefix[0]); pos += prefix[0].length;
            readString(quote, /r/i.test(prefix[0]), /f/i.test(prefix[0]));
            continue;
          }
        }
        if (ch === '"') {
          readString(rest === '"""' ? '"""' : '"', kotlin && rest === '"""');
          continue;
        }
        if (ch === "'") {
          if (python) { readString("'", false); continue; }
          m = source.slice(pos).match(/^'(?:\\(?:u[0-9a-fA-F]{4}|.)|[^'\\\n])*'/);
          if (m) { push('str', m[0]); pos += m[0].length; continue; }
        }
        // Numbers: 42, 1_000, 3.14, 2.0f, 10L, 1e-3, 0xFF6200EE, 0b1010, 42u
        m = source.slice(pos).match(/^(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|(?:\d[\d_]*)?\.\d[\d_]*(?:[eE][+-]?\d+)?|\d[\d_]*(?:[eE][+-]?\d+)?)(?:[fFdDlL]|[uU][lL]?|LL|ll)?/);
        if (m && /\d/.test(ch === '.' ? source[pos + 1] || '' : ch) && !(ch === '.' && tokens.length && /^(id|num)$/.test(tokens[tokens.length - 1].t))) {
          push('num', m[0]); pos += m[0].length; continue;
        }
        // Annotations and labels
        if (ch === '@') {
          const previous = tokens[tokens.length - 1];
          m = source.slice(pos).match(/^@(?:(?:file|get|set|param|field|property|receiver|setparam|delegate):)?[\p{L}_][\p{L}\p{N}_]*(?:\.[\p{L}_][\p{L}\p{N}_]*)*/u);
          if (m) {
            // "return@forEach", "this@MainActivity": a label glued to the previous word
            if (kotlin && previous && previous.t === 'id') {
              const label = source.slice(pos).match(/^@[\p{L}_][\p{L}\p{N}_]*/u)[0];
              push('label', label); pos += label.length; continue;
            }
            push('ann', m[0]); pos += m[0].length; continue;
          }
        }
        // Identifiers (also `backticked names` in Kotlin)
        if (kotlin && ch === '`') {
          m = source.slice(pos).match(/^`[^`\n]+`/);
          if (m) { push('id', m[0]); pos += m[0].length; continue; }
        }
        if (IDENT_START.test(ch)) {
          m = source.slice(pos).match(/^[\p{L}_][\p{L}\p{N}_]*/u)[0];
          // "outer@ for (...)": a label definition
          if (kotlin && source[pos + m.length] === '@' && !IDENT_START.test(source[pos + m.length + 1] || '')) {
            push('label', m + '@'); pos += m.length + 1; continue;
          }
          push('id', m); pos += m.length; continue;
        }
        // Operators and punctuation
        const op = OPERATORS.find(candidate => source.startsWith(candidate, pos) &&
          !(candidate === '//' && !python) && !(candidate === '**' && !python) && !(candidate === '<<' && !cpp));
        m = op || ch;
        if (inTemplate) {
          if (m === '{') depth += 1;
          if (m === '}') depth -= 1;
        }
        push('op', m); pos += m.length;
      }
    }

    readCode(false);
    return tokens;
  }

  /* ------------------------------------------------------------------------
     Word lists
     ------------------------------------------------------------------------ */

  const KOTLIN_HARD = words(`as break class continue do else false for fun if in interface is null object
    package return super this throw true try typealias typeof val var when while import`);
  const KOTLIN_MODIFIERS = words(`abstract actual annotation companion const crossinline data enum expect
    external final infix inline inner internal lateinit noinline open operator out override private
    protected public reified sealed suspend tailrec vararg value`);
  const KOTLIN_DECLARATION_START = words(`class interface object fun val var constructor typealias get set init`);
  const RESOURCE_TYPES = words(`string plurals array drawable mipmap color dimen id raw font layout menu
    xml anim style integer bool`);

  // Composable functions from Compose and Material 3 (Android Studio colors their calls separately).
  // Composable functions declared on the page (`@Composable fun TaskItem`) are added at run time.
  const COMPOSABLES = words(`Text BasicText Button TextButton OutlinedButton ElevatedButton FilledTonalButton
    IconButton FilledIconButton OutlinedIconButton IconToggleButton FloatingActionButton
    SmallFloatingActionButton LargeFloatingActionButton ExtendedFloatingActionButton Icon Image
    Column Row Box BoxWithConstraints Spacer Surface Scaffold TopAppBar CenterAlignedTopAppBar
    MediumTopAppBar LargeTopAppBar BottomAppBar NavigationBar NavigationBarItem NavigationRail
    NavigationRailItem LazyColumn LazyRow LazyVerticalGrid LazyHorizontalGrid Card ElevatedCard
    OutlinedCard Checkbox TriStateCheckbox Switch RadioButton Slider RangeSlider TextField
    OutlinedTextField BasicTextField AlertDialog BasicAlertDialog Dialog HorizontalDivider
    VerticalDivider Divider MaterialTheme ModalBottomSheet DropdownMenu DropdownMenuItem
    ExposedDropdownMenuBox FilterChip AssistChip InputChip SuggestionChip SnackbarHost Snackbar
    LinearProgressIndicator CircularProgressIndicator ListItem Badge BadgedBox Tab TabRow
    PrimaryTabRow SegmentedButton SingleChoiceSegmentedButtonRow DatePicker DatePickerDialog
    TimePicker Tooltip PlainTooltip SelectionContainer AnimatedVisibility AnimatedContent Crossfade
    CompositionLocalProvider LaunchedEffect DisposableEffect SideEffect NavDisplay NavHost
    ProvideTextStyle
    remember rememberSaveable rememberCoroutineScope rememberScrollState rememberLazyListState
    rememberNavBackStack rememberNavController rememberTopAppBarState rememberModalBottomSheetState
    rememberDatePickerState rememberSnackbarHostState rememberUpdatedState rememberSaveableStateHolderNavEntryDecorator
    rememberViewModelStoreNavEntryDecorator stringResource pluralStringResource painterResource
    dimensionResource colorResource vectorResource collectAsState collectAsStateWithLifecycle
    viewModel isSystemInDarkTheme produceState animateColorAsState animateDpAsState animateFloatAsState`);

  let pageComposablesScanned = false;
  function collectComposables(source) {
    const pattern = /@Composable\b(?:\s*@\w+(?:\([^)]*\))?)*\s+(?:(?:private|internal|public|inline|override|actual)\s+)*fun\s+(?:<[^>]*>\s*)?(?:[A-Z]\w*\.)?([\p{L}_][\p{L}\p{N}_]*)/gu;
    let match;
    while ((match = pattern.exec(source)) !== null) {
      COMPOSABLES.add(match[1]);
    }
  }
  function scanPageComposables() {
    if (pageComposablesScanned || typeof document === 'undefined') return;
    pageComposablesScanned = true;
    document.querySelectorAll('pre code').forEach(code => collectComposables(code.textContent));
  }

  const JAVA_KEYWORDS = words(`abstract assert boolean break byte case catch char class const continue default
    do double else enum extends final finally float for goto if implements import instanceof int interface
    long native new package private protected public return short static strictfp super switch
    synchronized this throw throws transient try void volatile while var record sealed permits yield
    true false null`);
  const CPP_KEYWORDS = words(`alignas alignof and asm auto bool break case catch char char8_t char16_t
    char32_t class concept const consteval constexpr constinit const_cast continue co_await co_return
    co_yield decltype default delete do double dynamic_cast else enum explicit export extern false float
    for friend goto if inline int long mutable namespace new noexcept not nullptr operator or private
    protected public register reinterpret_cast requires return short signed sizeof static static_assert
    static_cast struct switch template this thread_local throw true try typedef typeid typename union
    unsigned using virtual void volatile wchar_t while override final`);
  const PYTHON_KEYWORDS = words(`False None True and as assert async await break class continue def del elif
    else except finally for from global if import in is lambda nonlocal not or pass raise return try
    while with yield match case`);

  /* ------------------------------------------------------------------------
     Classification
     ------------------------------------------------------------------------ */

  const isSig = token => token.t !== 'ws' && token.t !== 'comment' && token.t !== 'doc';

  /** Index of the token after a generic argument list starting at `index` ("<"), or -1. */
  function skipGenerics(tokens, index) {
    let depth = 0;
    for (let i = index; i < tokens.length && i < index + 40; i += 1) {
      const token = tokens[i];
      if (!isSig(token)) continue;
      if (token.v === '<') depth += 1;
      else if (token.v === '>') { depth -= 1; if (depth === 0) return i + 1; }
      else if (token.t !== 'id' && !/^(,|\?|\.|\*|\(|\)|->|:)$/.test(token.v)) return -1;
    }
    return -1;
  }

  function classify(tokens, language) {
    const kotlin = language === 'kotlin';
    const python = language === 'python';
    const keywordSet = { kotlin: KOTLIN_HARD, java: JAVA_KEYWORDS, cpp: CPP_KEYWORDS, python: PYTHON_KEYWORDS }[language] || KOTLIN_HARD;
    const sig = [];
    tokens.forEach((token, index) => { if (isSig(token)) sig.push(index); });
    const tok = k => (k >= 0 && k < sig.length ? tokens[sig[k]] : null);
    const val = k => (tok(k) ? tok(k).v : '');

    // Names declared with `var` (Android Studio underlines mutable variables and properties)
    const mutable = new Set();
    if (kotlin) {
      sig.forEach((index, k) => {
        if (tokens[index].v === 'var' && val(k - 1) !== '.' && tok(k + 1) && tok(k + 1).t === 'id') {
          mutable.add(val(k + 1));
        }
      });
    }

    const parens = [];   // { call, header }
    const braces = [];   // 'class' | 'block'
    let pendingClass = false;  // after "class Name" until its body "{" (or the next declaration)
    let pendingDepth = 0;
    let afterFun = false;       // between "fun" and the function name
    let importLine = false;
    let previousLine = -1;

    // Line number of each token, for "import ..." lines
    let line = 0;
    const lineOf = [];
    tokens.forEach((token, index) => {
      lineOf[index] = line;
      line += (token.v.match(/\n/g) || []).length;
    });

    const isCallAt = k => {
      const next = val(k + 1);
      if (next === '(' || (next === '{' && kotlin)) return true;
      if (next === '<' && kotlin) {
        const after = skipGenerics(tokens, sig[k + 1]);
        if (after < 0) return false;
        let i = after;
        while (i < tokens.length && !isSig(tokens[i])) i += 1;
        return i < tokens.length && (tokens[i].v === '(' || tokens[i].v === '{');
      }
      return false;
    };

    // A call of a composable function declared elsewhere (e.g. `TasksTheme { ... }` from Theme.kt):
    // it takes a trailing lambda (constructors do not) or a `modifier =` argument.
    const looksComposable = k => {
      if (val(k - 1) === ':' || (val(k - 1) === ',' && pendingClass)) return false; // supertype: class A : ViewModel() {
      if (val(k + 1) === '{') return true;
      if (val(k + 1) !== '(') return false;
      let depth = 0;
      for (let j = k + 1; j < sig.length; j += 1) {
        const v = val(j);
        if (v === '(' || v === '{' || v === '[') depth += 1;
        else if (v === ')' || v === '}' || v === ']') {
          depth -= 1;
          if (depth === 0) return val(j + 1) === '{' && lineOf[sig[j + 1]] === lineOf[sig[j]];
        } else if (depth === 1 && v === 'modifier' && val(j + 1) === '=') return true;
      }
      return false;
    };

    for (let k = 0; k < sig.length; k += 1) {
      const token = tok(k);
      const prev = val(k - 1);
      const next = val(k + 1);

      if (lineOf[sig[k]] !== previousLine) {
        importLine = false;
        previousLine = lineOf[sig[k]];
      }

      if (token.t === 'op') {
        if (token.v === '(') {
          const before = tok(k - 1);
          const header = pendingClass && parens.length === pendingDepth && before && before.t === 'id';
          // A call or annotation argument list (named arguments are possible inside), not "if (" or "fun f("
          const call = !header && !!before && (before.t === 'ann' || before.v === '>' ||
            (before.t === 'id' && before.cls !== 'keyword' && before.cls !== 'function'));
          parens.push({ call, header });
          afterFun = false;
        } else if (token.v === ')') {
          parens.pop();
        } else if (token.v === '{') {
          for (let j = k + 1; j < sig.length && tok(j).t === 'id'; j += 2) {
            if (val(j + 1) === '->') { for (let p = k + 1; p <= j; p += 2) tok(p).decl = 'param'; break; }
            if (val(j + 1) !== ',') break;
          }
          braces.push(pendingClass && parens.length === pendingDepth ? 'class' : 'block');
          pendingClass = false;
          afterFun = false;
        } else if (token.v === '}') {
          braces.pop();
        } else if (token.v === '=' && parens.length === pendingDepth) {
          pendingClass = false;
          afterFun = false;
        }
        continue;
      }
      if (token.t !== 'id') continue;
      if (importLine) { token.cls = 'plain'; continue; }

      const name = token.v;
      const memberAccess = prev === '.' || prev === '?.';
      const call = isCallAt(k);
      const addMutable = cls => (mutable.has(name) ? cls + ' mutable' : cls);
      const inClassBody = braces[braces.length - 1] === 'class' && parens.length === 0;
      const inClassHeader = parens.length > 0 && parens[parens.length - 1].header;

      // --- Keywords -----------------------------------------------------
      if (!memberAccess && prev !== '::' && keywordSet.has(name)) {
        token.cls = 'keyword';
        // The rest of "import a.b.C" / "package a.b" stays plain, as in Android Studio
        if (name === 'import' || name === 'package' || (python && name === 'from')) importLine = true;
        if (name === 'fun' || (python && name === 'def')) afterFun = true;
        if (/^(val|var|fun)$/.test(name) && pendingClass && parens.length === pendingDepth) {
          pendingClass = false; // "data class Task(...)" without a body, followed by another declaration
        }
        if (/^(class|interface|object|struct|enum|record)$/.test(name)) {
          pendingClass = true;
          pendingDepth = parens.length;
        }
        continue;
      }
      if (kotlin && prev === '::' && name === 'class') { token.cls = 'keyword'; continue; }

      if (kotlin && !memberAccess) {
        const nextToken = tok(k + 1);
        const nextIsWord = nextToken && nextToken.t === 'id';
        // Modifiers: "data class", "private val", "override fun", "vararg items: String", "<out T>"
        if (KOTLIN_MODIFIERS.has(name) && prev !== 'val' && prev !== 'var' && prev !== 'fun') {
          if (name === 'value' ? next === 'class'
            : (nextIsWord && (KOTLIN_HARD.has(next) || KOTLIN_MODIFIERS.has(next) || KOTLIN_DECLARATION_START.has(next) ||
                (/^(vararg|noinline|crossinline)$/.test(name) && val(k + 2) === ':') ||
                (/^(out|in|reified)$/.test(name) && (prev === '<' || prev === ',')))) ||
              (name === 'suspend' && next === '(' && (prev === ':' || prev === ',' || prev === '('))) {
            token.cls = 'keyword';
            continue;
          }
        }
        // Soft keywords that depend on their place
        const lineStart = k === 0 || lineOf[sig[k - 1]] !== lineOf[sig[k]] || (tok(k - 1).cls === 'keyword' && KOTLIN_MODIFIERS.has(prev));
        if ((name === 'get' || name === 'set') && lineStart && (next === '(' || next === '=' || next === '{' || !next || lineOf[sig[k + 1]] !== lineOf[sig[k]])) {
          token.cls = 'keyword'; continue;
        }
        if ((name === 'init' && next === '{') || (name === 'constructor' && next === '(') ||
          ((name === 'catch' || name === 'finally') && (next === '(' || next === '{')) ||
          (name === 'by' && k > 0 && prev !== 'val' && prev !== 'var' && prev !== '(' && prev !== ',' && next !== '=' && next !== ':' && next !== '(') ||
          (name === 'field' && prev !== 'val' && prev !== 'var' && next !== '(') ||
          (name === 'where' && (prev === ')' || prev === '>') && val(k + 2) === ':')) {
          token.cls = 'keyword'; continue;
        }
      }

      // --- Declarations ---------------------------------------------------
      if (afterFun) {
        if (next === '.' || next === '<' && !kotlin) {
          token.cls = 'type';           // receiver type: fun Task.label()
        } else if (prev === '<' || prev === ',' && parens.length === 0 && val(k + 1) !== '(') {
          token.cls = 'type';           // type parameter: fun <T> name()
        } else {
          token.cls = 'function';
          afterFun = false;
        }
        continue;
      }
      if (/^(class|interface|object|typealias|struct|enum|record|namespace)$/.test(prev) && tok(k - 1).cls === 'keyword') {
        token.cls = 'type';
        continue;
      }
      if (kotlin && (prev === 'val' || prev === 'var') && tok(k - 1).cls === 'keyword') {
        token.decl = inClassBody || inClassHeader ? 'property' : 'local';
        token.cls = val(k - 2) === 'const' || ALL_CAPS.test(name) ? 'constant' : addMutable(token.decl);
        continue;
      }

      // --- Member access: task.title, Modifier.padding(...), Priority.HIGH, R.string.add -------
      if (memberAccess) {
        const owner = val(k - 2);
        const ownerOwner = val(k - 4);
        if (call) {
          token.cls = COMPOSABLES.has(name) && kotlin ? 'composable' : 'call';
        } else if (ownerOwner === 'R' && val(k - 3) === '.' && RESOURCE_TYPES.has(owner)) {
          token.cls = 'constant';      // R.string.app_name: a static field
        } else if (owner === 'R' && RESOURCE_TYPES.has(name)) {
          token.cls = 'type';          // R.string: a nested class
        } else if (ALL_CAPS.test(name)) {
          token.cls = 'constant';
        } else if (CAPITALIZED.test(name)) {
          token.cls = next === '.' ? 'type' : 'constant'; // Icons.Default.Add, Alignment.CenterHorizontally
        } else {
          token.cls = addMutable('property');
        }
        continue;
      }
      if (prev === '::') {
        if (call) token.cls = 'call';
        else if (CAPITALIZED.test(name) || (language === 'cpp' && (/^(<|>|,|::|\*|&)$/.test(next) || (tok(k + 1) && tok(k + 1).t === 'id')))) token.cls = 'type';
        continue;
      }

      // --- Function parameters: fun f(task: Task) ---------------------------
      const top = parens[parens.length - 1];
      if (kotlin && next === ':' && top && !top.call && !top.header && (prev === '(' || prev === ',' || KOTLIN_MODIFIERS.has(prev))) {
        token.decl = 'param';
        if (mutable.has(name)) token.cls = 'mutable';
        continue;
      }

      // --- Python: self, keyword arguments ---------------------------------
      if (python && (name === 'self' || name === 'cls')) {
        token.cls = 'property';
        continue;
      }

      // --- Named arguments: Text(text = ..., modifier = ...) ----------------
      if (next === '=' && (prev === '(' || prev === ',') && top && top.call) {
        token.cls = 'parameter';
        continue;
      }

      // --- Java / C++ declarations: "int main(", "String name;" -------------
      if (!kotlin && !python) {
        const before = tok(k - 1);
        const typeBefore = before && ((before.t === 'id' && before.cls !== 'keyword' && before.cls !== 'call') ||
          (before.cls === 'keyword' && /^(void|int|long|short|double|float|char|boolean|bool|auto|byte|unsigned|signed)$/.test(before.v)) ||
          before.v === '>' || before.v === ']' || before.v === '*' || before.v === '&');
        if (typeBefore && next === '(' && prev !== 'new' && parens.length === 0) {
          token.cls = 'function';
          continue;
        }
        if (typeBefore && inClassBody && /^(;|=|,)$/.test(next) && !CAPITALIZED.test(name)) {
          token.cls = 'property';
          continue;
        }
      }

      // --- Calls and the rest -------------------------------------------------
      if (call) {
        if (kotlin && (COMPOSABLES.has(name) || (CAPITALIZED.test(name) && looksComposable(k)))) token.cls = 'composable';
        else if (CAPITALIZED.test(name)) token.cls = 'type';  // constructor call: Task(...)
        else token.cls = 'call';
        continue;
      }
      if (ALL_CAPS.test(name)) {
        token.cls = 'constant';
      } else if (CAPITALIZED.test(name)) {
        token.cls = 'type';
      } else if (mutable.has(name)) {
        token.cls = 'mutable';
      }
    }
  }

  function colorBareProperties(tokens) {
    const properties = new Set();
    const hidden = new Set();
    tokens.forEach(token => {
      if (token.decl === 'property') properties.add(token.v);
      else if (token.decl) hidden.add(token.v);
    });
    tokens.forEach(token => {
      if (token.t === 'id' && !token.decl && (!token.cls || token.cls === 'mutable') &&
        properties.has(token.v) && !hidden.has(token.v)) {
        token.cls = token.cls ? 'property mutable' : 'property';
      }
    });
  }

  function render(tokens) {
    let output = '';
    tokens.forEach(token => {
      switch (token.t) {
        case 'comment': output += span('comment', token.v); break;
        case 'doc': output += renderDoc(token.v); break;
        case 'str': output += span('string', token.v); break;
        case 'esc': output += span('escape', token.v); break;
        case 'tpl': output += span('escape', token.v); break;
        case 'num': output += span('number', token.v); break;
        case 'ann': output += span('annotation', token.v); break;
        case 'label': output += span('label', token.v); break;
        case 'pre': output += span('keyword', token.v); break;
        case 'id': output += token.cls && token.cls !== 'local' && token.cls !== 'plain' ? span(token.cls.replace(/^local /, ''), token.v) : escapeHtml(token.v); break;
        default: output += escapeHtml(token.v);
      }
    });
    return output;
  }

  /** KDoc / Javadoc: the comment color, tags such as `@param` in bold. */
  function renderDoc(text) {
    const parts = text.split(/(@[a-zA-Z]+)/);
    return `<span class="tok-comment tok-doc">${parts.map((part, index) =>
      (index % 2 ? `<span class="tok-doc-tag">${escapeHtml(part)}</span>` : escapeHtml(part))).join('')}</span>`;
  }

  /* ------------------------------------------------------------------------
     TOML and XML
     ------------------------------------------------------------------------ */

  function highlightToml(source) {
    return source.split('\n').map(line => {
      let output = '';
      let rest = line;
      const section = rest.match(/^(\s*)(\[\[?[^\]]*\]\]?)/);
      if (section) {
        output += escapeHtml(section[1]) + span('keyword', section[2]);
        rest = rest.slice(section[0].length);
      }
      const pattern = /(#.*$)|("(?:\\.|[^"\\])*"|'[^']*')|([A-Za-z0-9_.-]+)(?=\s*=)|\b(true|false)\b|(\b\d[\d_.]*\b)/g;
      let cursor = 0;
      let match;
      while ((match = pattern.exec(rest)) !== null) {
        output += escapeHtml(rest.slice(cursor, match.index));
        if (match[1]) output += span('comment', match[1]);
        else if (match[2]) output += span('string', match[2]);
        else if (match[3]) output += span('parameter', match[3]);
        else if (match[4]) output += span('keyword', match[4]);
        else output += span('number', match[5]);
        cursor = match.index + match[0].length;
      }
      return output + escapeHtml(rest.slice(cursor));
    }).join('\n');
  }

  /** XML: comments and tags only; text between tags (e.g. Polish words in strings.xml) stays plain. */
  function highlightXmlTag(tag) {
    const parts = tag.match(/^(<[/?]?)([\w:.-]+)([\s\S]*?)([/?]?>)$/);
    if (!parts) {
      return escapeHtml(tag);
    }
    const attributePattern = /([\w:.-]+)(\s*=\s*)("[^"]*")/g;
    let attributes = '';
    let cursor = 0;
    let match;
    while ((match = attributePattern.exec(parts[3])) !== null) {
      attributes += escapeHtml(parts[3].slice(cursor, match.index))
        + span('parameter', match[1]) + escapeHtml(match[2]) + span('string', match[3]);
      cursor = match.index + match[0].length;
    }
    attributes += escapeHtml(parts[3].slice(cursor));
    return escapeHtml(parts[1]) + span('keyword', parts[2]) + attributes + escapeHtml(parts[4]);
  }

  function highlightXml(source) {
    const tokenPattern = /<!--[\s\S]*?-->|<[/?]?[\w:.-]+(?:\s+[\w:.-]+(?:\s*=\s*"[^"]*")?)*\s*[/?]?>/g;
    let output = '';
    let cursor = 0;
    let match;
    while ((match = tokenPattern.exec(source)) !== null) {
      output += escapeHtml(source.slice(cursor, match.index));
      output += match[0].startsWith('<!--') ? span('comment', match[0]) : highlightXmlTag(match[0]);
      cursor = match.index + match[0].length;
    }
    return output + escapeHtml(source.slice(cursor));
  }

  /* ------------------------------------------------------------------------
     Public API
     ------------------------------------------------------------------------ */

  const LANGUAGE_ALIASES = { kt: 'kotlin', kts: 'kotlin', 'c++': 'cpp', py: 'python', gradle: 'kotlin' };
  const LOOKS_LIKE_KOTLIN = /\b(fun|val|var|data\s+class|sealed\s+(class|interface)|@Composable|lateinit)\b/;

  function highlightCode(source, language) {
    let lang = (language || '').toLowerCase();
    lang = LANGUAGE_ALIASES[lang] || lang;
    if (!lang) {
      if (!LOOKS_LIKE_KOTLIN.test(source)) return escapeHtml(source); // undeclared block that is not Kotlin
      lang = 'kotlin';
    }
    if (lang === 'text' || lang === 'plain' || lang === 'output') return escapeHtml(source);
    if (lang === 'xml' || lang === 'html') return highlightXml(source);
    if (lang === 'toml') return highlightToml(source);
    if (!/^(kotlin|java|cpp|python)$/.test(lang)) lang = 'kotlin';
    if (lang === 'kotlin') {
      scanPageComposables();
      collectComposables(source);
    }
    const tokens = lex(source, lang);
    classify(tokens, lang);
    if (lang === 'kotlin') colorBareProperties(tokens);
    return render(tokens);
  }

  window.highlightCode = highlightCode;
  window.prettyPrintOne = function (source, language) {
    return highlightCode(decodeHtml(source), language);
  };

  /* ------------------------------------------------------------------------
     Step numbers in headings
     ------------------------------------------------------------------------ */

  function wrapStepNumber(heading) {
    if (heading.querySelector('.step-number')) {
      return;
    }
    const firstNode = heading.firstChild;
    if (!firstNode || firstNode.nodeType !== Node.TEXT_NODE) {
      return;
    }
    const match = firstNode.nodeValue.match(/^(\d+\.)(\s+)/);
    if (!match) {
      return;
    }
    const number = document.createElement('span');
    number.className = 'step-number';
    number.textContent = match[1];
    heading.insertBefore(number, firstNode);
    firstNode.nodeValue = firstNode.nodeValue.slice(match[0].length);
    heading.insertBefore(document.createTextNode(match[2]), firstNode);
  }

  const headingObserver = new MutationObserver(() => {
    document.querySelectorAll('h2.step-title').forEach(wrapStepNumber);
  });
  headingObserver.observe(document.documentElement, { childList: true, subtree: true });
}());
