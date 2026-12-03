// Copyright 2021, ARTCOMPILER INC
/*
  Error handling
  -- every range points to a node
  -- multiple ranges can point to the same node
  -- errors are associated with ranges
  -- errors are determined by nodes in context

  -- parser returns an ast which might compile to a list of errors of the form
     {from, to, message, severity}
  -- compiler checkers report these errors in the err callback arg
*/

import { folder } from "./folder.js";
import { Ast } from "./ast.js";
import { Env } from "./env.js";
import { StringStream } from "./stringstream.js";

let CodeMirror;
if (typeof CodeMirror === "undefined") {
  CodeMirror = {
    Pos: function () {
      return {};
    }
  };
}

let window;
if (typeof window === "undefined") {
  window = {};
  window = {
    gcexports: {
      coords: {},
      errors: []
    },
    isSynthetic: true
  };
}

let scanTime = 0;
let scanCount = 0;
window.gcexports.scanTime = function () {
  return scanTime;
};
window.gcexports.scanCount = function () {
  return scanCount;
};

let parseTime = 0;

window.gcexports.parseTime = function () {
  return parseTime;
};

let parseCount = 0;
window.gcexports.parseCount = function () {
  return parseCount;
};

function getCoord(ctx) {
  return ctx.state.nextTokenCoord;
}

function getPos(ctx) {
  return ctx.scan.stream.pos;
}

// Where the last token scanned ends (UTF-16 code units, exclusive), as recorded
// by peek(), whatever the stream has skipped since.
// Where a token starts: past the whitespace the scanner skipped before it (the
// same four characters start() skips). parse() skips spaces, tabs and newlines
// between steps but not a carriage return, so a token after a CRLF line break
// would otherwise start at the \r.
function skipSpace(ctx, from, to) {
  const s = ctx.scan.stream.string;
  while (from < to && (s[from] === " " || s[from] === "\t" || s[from] === "\n" || s[from] === "\r")) {
    from++;
  }
  return from;
}

function tokenEnd(ctx) {
  return ctx.state.nextTokenCoord ? ctx.state.nextTokenCoord.to : getPos(ctx);
}

// A stack's first line is the error message, which can carry program source
// (an unterminated string's message runs to the end of the program). Log the
// message's length and the frames, never the message itself.
function redactedStack(x) {
  if (!(x instanceof Error)) {
    return `non-Error ${typeof x}`;
  }
  const frames = String(x.stack || "").split("\n").filter(l => /^\s+at /.test(l));
  return `${x.name} msgLen=${String(x.message).length}\n${frames.join("\n")}`;
}

export function assertErr(ctx, b, str, coord) {
  if (!b) {
    // Push error into state errors collection
    if (!ctx.state.errors) {
      ctx.state.errors = [];
    }
    ctx.state.errors.push({
      message: str,
      coord
    });

    // Create error node in AST
    Ast.error(ctx, str, coord);
    throw new Error(str);
  }
}

export const parse = (function () {
  function assert(b, str) {
    if (!b) {
      // Just throw a simple error with the message "Syntax Error" if none provided
      // This will be caught by our catch-all handler
      throw new Error(str || "Syntax Error");
    }
  }

  const keywords = window.gcexports.keywords = {
    let: { tk: 0x12, cls: "keyword" },
    tag: { tk: 0x16, cls: "keyword" },
    if: { tk: 0x05, cls: "keyword" },
    then: { tk: 0x06, cls: "keyword" },
    else: { tk: 0x07, cls: "keyword" },
    case: { tk: 0x0F, cls: "keyword" },
    of: { tk: 0x10, cls: "keyword" },
    end: { tk: 0x11, cls: "keyword", length: 0 },
    true: { tk: 0x14, cls: "val", length: 0 },
    false: { tk: 0x14, cls: "val", length: 0 },
    null: { tk: 0x15, cls: "val", length: 0 },
    val: { tk: 1, name: "VAL", cls: "function", length: 2, arity: 2 },
    key: { tk: 1, name: "KEY", cls: "function", length: 2, arity: 2 },
    length: { tk: 1, name: "LEN", cls: "function", length: 1, arity: 1 },
    concat: { tk: 1, name: "CONCAT", cls: "function", length: 2, arity: 2 },
    add: { tk: 1, name: "ADD", cls: "function", length: 2, arity: 2 },
    mul: { tk: 1, name: "MUL", cls: "function", length: 2, arity: 2 },
    pow: { tk: 1, name: "POW", cls: "function", length: 2, arity: 2 },
    style: { tk: 1, name: "STYLE", cls: "function", length: 2, arity: 2 },
    map: { tk: 1, name: "MAP", cls: "function", length: 2, arity: 2 },
    apply: { tk: 1, name: "APPLY", cls: "function", length: 2, arity: 2 },
    in: { tk: 1, name: "IN", cls: "function", length: 0, arity: 0 },
    arg: { tk: 1, name: "ARG", cls: "function", length: 1, arity: 1 },
    data: { tk: 1, name: "DATA", cls: "function", length: 1, arity: 1 },
    json: { tk: 1, name: "JSON", cls: "function", length: 1, arity: 1 },
  };

  const CC_DOUBLEQUOTE = 0x22;
  const CC_DOLLAR = 0x24;
  const CC_SINGLEQUOTE = 0x27;
  const CC_BACKTICK = 0x60;
  const CC_LEFTBRACE = 0x7B;
  // const CC_RIGHTBRACE = 0x7D;

  const TK_IDENT = 0x01;
  const TK_NUM = 0x02;
  const TK_STR = 0x03;
  const TK_EQUAL = 0x04;
  const TK_IF = 0x05;
  const TK_THEN = 0x06;
  const TK_ELSE = 0x07;
  const TK_RETURN = 0x08;
  const TK_IS = 0x09;
  const TK_POSTOP = 0x0A;
  const TK_PREOP = 0x0B;
  const TK_FUN = 0x0C;
  const TK_VAL = 0x0D;
  const TK_BINOP = 0x0E;
  const TK_CASE = 0x0F;
  const TK_OF = 0x10;
  const TK_END = 0x11;
  const TK_LET = 0x12;
  const TK_OR = 0x13;
  const TK_BOOL = 0x14;
  const TK_NULL = 0x15;
  const TK_TAG = 0x16;
  // const TK_IN = 0x17;

  const TK_LEFTPAREN = 0xA1;
  const TK_RIGHTPAREN = 0xA2;
  const TK_LEFTBRACKET = 0xA3;
  const TK_RIGHTBRACKET = 0xA4;
  const TK_LEFTBRACE = 0xA5;
  const TK_RIGHTBRACE = 0xA6;
  const TK_PLUS = 0xA7;
  const TK_MINUS = 0xA8;
  const TK_DOT = 0xA9;
  const TK_COLON = 0xAA;
  const TK_COMMA = 0xAB;
  const TK_BACKQUOTE = 0xAC;
  const TK_COMMENT = 0xAD;
  const TK_LEFTANGLE = 0xAE;
  const TK_RIGHTANGLE = 0xAF;
  // const TK_DOUBLELEFTBRACE = 0xB0;
  // const TK_DOUBLERIGHTBRACE = 0xB1;
  const TK_STRPREFIX = 0xB2;
  const TK_STRMIDDLE = 0xB3;
  const TK_STRSUFFIX = 0xB4;
  const TK_DOTDOT = 0xB5;

  // Process escape sequences in a string lexeme
  function processEscapeSequences(str) {
    // The string still has backslash escape sequences
    // Process them to get the actual string value
    let result = "";
    let i = 0;
    while (i < str.length) {
      if (str[i] === '\\' && i + 1 < str.length) {
        // Handle escape sequence
        const nextChar = str[i + 1];
        switch (nextChar) {
          case '\\':
          case '"':
          case "'":
          case '`':
            result += nextChar;
            break;
          case 'n':
            result += '\n';
            break;
          case 't':
            result += '\t';
            break;
          case 'r':
            result += '\r';
            break;
          case '$':
            result += '$';
            break;
          default:
            // Unknown escape, keep the backslash and character
            result += '\\' + nextChar;
            break;
        }
        i += 2;
      } else {
        result += str[i];
        i++;
      }
    }
    return result;
  }

  function tokenToLexeme(tk) {
    switch (tk) {
      case TK_EQUAL: return "a '=' symbol";
      case TK_IF: return "the 'if' keyword";
      case TK_THEN: return "the 'then' keyword";
      case TK_ELSE: return "the 'else' keyword";
      case TK_RETURN: return "the 'return' keyword";
      case TK_IS: return "the 'is' keyword";
      case TK_FUN: return "the 'fun' keyword";
      case TK_VAL: return "the 'val' keyword";
      case TK_CASE: return "the 'case' keyword";
      case TK_OF: return "the 'of' keyword";
      case TK_END: return "the 'end' keyword";
      case TK_LET: return "the 'let' keyword";
      case TK_TAG: return "the 'tag' keyword";
      case TK_OR: return "the 'or' keyword";
      case TK_POSTOP:
      case TK_PREOP:
      case TK_BINOP:
        return "an operator";
      case TK_LEFTPAREN: return "a '('";
      case TK_RIGHTPAREN: return "a ')'";
      case TK_LEFTBRACKET: return "a '['";
      case TK_RIGHTBRACKET: return "a ']'";
      case TK_LEFTBRACE: return "a '{'";
      case TK_RIGHTBRACE: return "a '}'";
      case TK_LEFTANGLE: return "a '<'";
      case TK_RIGHTANGLE: return "a '>'";
      case TK_PLUS: return "a '+'";
      case TK_MINUS: return "a '-'";
      case TK_DOT: return "a '.'";
      case TK_DOTDOT: return "a '..'";
      case TK_COLON: return "a ':'";
      case TK_COMMA: return "a ','";
      case TK_BACKQUOTE: return "a '`'";
      case TK_COMMENT: return "a comment";
      case 0: return "the end of the program";
    }
    return "an expression";
  }

  function eat(ctx, tk) {
    const nextToken = next(ctx);
    if (nextToken !== tk) {
      const to = tokenEnd(ctx);
      const from = to - lexeme.length;
      const errorMessage = "Expecting " + tokenToLexeme(tk) +
                          ", found " + tokenToLexeme(nextToken) + ".";

      // Use assertErr to ensure error is tracked consistently
      assertErr(ctx, false, errorMessage, { from, to });

      next(ctx); // Advance past error.
      throw new Error(errorMessage);
    }
  }

  function match(ctx, tk) {
    if (peek(ctx) === tk) {
      return true;
    } else {
      return false;
    }
  }

  function next(ctx) {
    const tk = peek(ctx);
    ctx.state.nextToken = -1;
    scanCount++;
    return tk;
  }

  function peekNextToken(ctx) {
    // 2-token lookahead: peek at the token after the current one
    const savedNextToken = ctx.state.nextToken;
    const savedNextTokenCoord = ctx.state.nextTokenCoord;
    const savedLexeme = lexeme;
    const savedPos = ctx.scan.stream.pos;
    const savedScan = saveScanState(ctx);
    next(ctx);
    const tk2 = peek(ctx);
    ctx.state.nextToken = savedNextToken;
    ctx.state.nextTokenCoord = savedNextTokenCoord;
    lexeme = savedLexeme;
    ctx.scan.stream.pos = savedPos;
    restoreScanState(ctx, savedScan);
    return tk2;
  }

  // Scanning a token can enter or leave a template interpolation. Lookahead rewinds the stream
  // and rescans, so it must rewind this bookkeeping too or the rescan applies it twice.
  function saveScanState(ctx) {
    return {
      quoteCharStack: ctx.state.quoteCharStack.slice(),
      braceDepthStack: ctx.state.braceDepthStack.slice(),
    };
  }
  function restoreScanState(ctx, saved) {
    ctx.state.quoteCharStack = saved.quoteCharStack;
    ctx.state.braceDepthStack = saved.braceDepthStack;
  }

  function isBindingKeyStart(ctx) {
    return match(ctx, TK_IDENT) || match(ctx, TK_STR) || match(ctx, TK_STRPREFIX) ||
           match(ctx, TK_TAG) || match(ctx, TK_NUM) || match(ctx, TK_BOOL);
  }

  function isBindingStart(ctx) {
    // 2-token lookahead: a key token followed by a colon.
    if (isBindingKeyStart(ctx)) {
      return peekNextToken(ctx) === TK_COLON;
    }
    return false;
  }

  function peek(ctx) {
    let tk;
    const nextToken = ctx.state.nextToken;
    if (nextToken < 0) {
      const from = getPos(ctx);
      const t0 = new Date();
      tk = ctx.scan.start(ctx);
      const t1 = new Date();
      scanTime += (t1 - t0);
      ctx.state.nextToken = tk;
      const to = getPos(ctx);
      ctx.state.nextTokenCoord = { from: skipSpace(ctx, from, to), to };
    } else {
      tk = nextToken;
    }
    return tk;
  }

  // Parsing functions -- each parsing function consumes a single token and
  // returns a continuation function for parsing the rest of the string.

  function nul(ctx, cc) {
    eat(ctx, TK_NULL);
    cc.cls = "number";
    Ast.nul(ctx);
    return cc;
  }

  function bool(ctx, cc) {
    eat(ctx, TK_BOOL);
    cc.cls = "number";
    Ast.bool(ctx, lexeme === "true");
    return cc;
  }

  function number(ctx, cc) {
    eat(ctx, TK_NUM);
    cc.cls = "number";
    Ast.number(ctx, lexeme);
    return cc;
  }

  /*
  Str :
    STR
    STRPREFIX StrSuffix

  StrSuffix :
    Expr STRMIDDLE StrSuffix
    Expr STRSUFFIX
  */

  function str(ctx, cc) {
    if (match(ctx, TK_STR)) {
      eat(ctx, TK_STR);
      // Process escape sequences in the lexeme
      const processedStr = processEscapeSequences(lexeme);
      Ast.string(ctx, processedStr, getCoord(ctx)); // strip quotes;
      cc.cls = "string";
      return cc;
    } else if (match(ctx, TK_STRPREFIX)) {
      ctx.state.inStr++;
      eat(ctx, TK_STRPREFIX);
      startCounter(ctx);
      const processedPrefix = processEscapeSequences(lexeme);
      Ast.string(ctx, processedPrefix, getCoord(ctx)); // strip quotes;
      countCounter(ctx);
      const ret = function (ctx) {
        return strSuffix(ctx, function (ctx) {
          ctx.state.inStr--;
          eat(ctx, TK_STRSUFFIX);
          const processedSuffix = processEscapeSequences(lexeme);
          Ast.string(ctx, processedSuffix, getCoord(ctx)); // strip quotes;
          countCounter(ctx);
          const count = ctx.state.exprc;
          stopCounter(ctx);
          Ast.concat(ctx, count);
          cc.cls = "string";
          return cc;
        });
      };
      ret.cls = "string";
      return ret;
    }
    assert(false);
  }
  function strSuffix(ctx, resume) {
    if (match(ctx, TK_STRSUFFIX)) {
      // We have a STRSUFFIX so we are done.
      return resume;
    }
    return strPart(ctx, function (ctx) {
      let ret;
      if (match(ctx, TK_STRMIDDLE)) {
        // Not done yet.
        eat(ctx, TK_STRMIDDLE);
        const processedMiddle = processEscapeSequences(lexeme);
        Ast.string(ctx, processedMiddle, getCoord(ctx)); // strip quotes;
        countCounter(ctx);
        ret = function (ctx) {
          return strSuffix(ctx, resume);
        };
        ret.cls = "string";
        return ret;
      }
      ret = function (ctx) {
        return strSuffix(ctx, resume);
      };
      ret.cls = "string";
      return ret;
    });
  }
  // One `${…}` of a template. The whole interpolation is ONE concat part: its expressions are
  // grouped like `(…)`, so an application folds inside it -- `${add 1 2}` used to become the
  // three parts `add`, `1`, `2`. If the language defines the built-in `str`, the part is
  // wrapped in it so any value interpolates as text; without it, the part is left as is.
  function strPart(ctx, resume) {
    const coord = getCoord(ctx);
    startCounter(ctx);
    return strPartExprs(ctx, function (ctx) {
      // Group only when the interpolation holds several expressions (an application is
      // several until folded). A single one keeps exactly the tree it always had.
      const count = ctx.state.exprc;
      if (count > 1) {
        Ast.exprs(ctx, count);
      }
      stopCounter(ctx);
      if (count > 1) {
        Ast.parenExpr(ctx, coord);
      }
      const word = Env.findWord(ctx, "str");
      if (word && word.cls === "function" && !word.nid) {
        Ast.push(ctx, { tag: word.name, elts: [Ast.pop(ctx)], coord });
      }
      countCounter(ctx);
      return resume(ctx);
    });
  }
  function strPartExprs(ctx, cc) {
    return expr(ctx, function (ctx) {
      countCounter(ctx);
      if (match(ctx, TK_STRMIDDLE) || match(ctx, TK_STRSUFFIX)) {
        return cc(ctx);
      }
      return strPartExprs(ctx, cc);
    });
  }
  function ident(ctx, cc) {
    eat(ctx, TK_IDENT);
    Ast.name(ctx, lexeme, getCoord(ctx));
    cc.cls = "variable";
    return cc;
  }
  function bindingName(ctx, cc) {
    if (match(ctx, TK_IDENT)) {
      eat(ctx, TK_IDENT);
      Ast.tag(ctx, lexeme, getCoord(ctx));
      cc.cls = "variable";
      return cc;
    }
    if (match(ctx, TK_TAG)) {
      eat(ctx, TK_TAG);
      Ast.tag(ctx, lexeme, getCoord(ctx));
      cc.cls = "variable";
      return cc;
    }
    if (match(ctx, TK_NUM)) {
      return number(ctx, cc);
    }
    return str(ctx, cc);
  }
  function defName(ctx, cc, allowPattern) {
    if (match(ctx, TK_LEFTBRACKET) || match(ctx, TK_LEFTBRACE)) {
      if (!allowPattern) {
        next(ctx);
        assertErr(ctx, false, "Pattern matching on function arguments is disallowed.", getCoord(ctx));
        throw new Error("Pattern matching on function arguments is disallowed.");
      }
      return paramPattern(ctx, cc);
    } else {
      eat(ctx, TK_IDENT);
      Env.addWord(ctx, lexeme, {
        tk: TK_IDENT,
        cls: "val",
        name: lexeme,
        offset: ctx.state.paramc,
        nid: 0
      });
      Ast.name(ctx, lexeme);
      cc.cls = "val";
      return cc;
    }
  }
  // `<[x y] z: ...>`: a list or record pattern as a lambda parameter. The lambda takes a
  // hidden parameter in the pattern's place, and each pattern variable is bound, as in a
  // `let` pattern, to the part of that parameter it names: `x` is `VAL(NUM 0, IDENT %p0)`.
  // Hidden names start with `%`, which no identifier can, and are unique per program: the
  // compiler resolves names dynamically, so an inner lambda reusing one would capture an
  // outer pattern's variables. The pattern itself is kept on the hidden word so the LAMBDA
  // node can carry it (elts[2]) for unparse to resugar.
  function paramPattern(ctx, cc) {
    const hidden = `%p${ctx.state.hiddenParamc = (ctx.state.hiddenParamc || 0) + 1}`;
    const word = {
      tk: TK_IDENT,
      cls: "val",
      name: hidden,
      offset: ctx.state.paramc,
      nid: 0
    };
    Env.addWord(ctx, hidden, word);
    return pattern(ctx, function (ctx) {
      const patternNid = Ast.pop(ctx);
      word.source = patternNid;
      bindLetPattern(ctx, patternNid, Ast.intern(ctx, { tag: "IDENT", elts: [hidden] }), "parameter");
      Ast.name(ctx, hidden); // Popped by params().
      cc.cls = "punc";
      return cc;
    });
  }
  function name(ctx, cc) {
    eat(ctx, TK_IDENT);
    // The token's own end, recorded when it was scanned. The stream can be past
    // it by now: a token peeked in one step (a list element after the element
    // before it) is eaten in the next, after parse() has skipped the whitespace
    // that follows it, so the stream's position would put it one or more units
    // late ([1 foo bar] put foo at 4, not 3).
    const to = tokenEnd(ctx);
    const from = to - lexeme.length;
    const coord = { from, to };
    const word = Env.findWord(ctx, lexeme);
    if (word) {
      cc.cls = word.cls;
      if (word.cls === "number" && word.val) {
        Ast.number(ctx, word.val, coord);
      } else if (word.cls === "string" && word.val) {
        Ast.string(ctx, word.val, coord);
      } else {
        if (word.nid) {
          Ast.push(ctx, word.nid);
        } else {
          Ast.name(ctx, lexeme, coord);
        }
      }
    } else {
      assertErr(ctx, false, `Undefined reference '${lexeme}'.`, coord);
    }
    // assert(cc, "name");
    return cc;
  }
  function record(ctx, cc) {
    // Parse record
    eat(ctx, TK_LEFTBRACE);
    startCounter(ctx);
    const ret = function (ctx) {
      if (match(ctx, TK_RIGHTBRACE)) {
        eat(ctx, TK_RIGHTBRACE);
        Ast.record(ctx);
        stopCounter(ctx);
        cc.cls = "punc";
        return cc;
      }
      return recordBinding(ctx, function (ctx) {
        eat(ctx, TK_RIGHTBRACE);
        Ast.record(ctx);
        stopCounter(ctx);
        cc.cls = "punc";
        return cc;
      });
    };
    ret.cls = "punc";
    return ret;
  }
  // A record field is an expression, not a program: `let` binds for the rest of
  // the enclosing program, which a field has no way to delimit. Reject it where
  // it appears instead of letting it fall through to whatever the expression
  // grammar makes of the leftover `..`.
  function assertNoLetDef(ctx) {
    if (match(ctx, TK_LET)) {
      assertErr(
        ctx,
        false,
        "A let definition is not allowed in a record field.",
        getCoord(ctx),
      );
    }
  }
  function recordBinding(ctx, cc) {
    // Parse one binding: `key: value-exprs`, or the shorthand `key` alone.
    // Classify the key while it is still unread -- match() only peeks, and the
    // token it caches is the one bindingName is about to eat. There is no way
    // back afterwards: bindingName turns both TK_IDENT and TK_TAG keys into a
    // TAG node, and only identifiers may elide their value.
    assertNoLetDef(ctx);
    const keyIsIdent = match(ctx, TK_IDENT);
    return bindingName(ctx, function (ctx) {
      if (match(ctx, TK_COLON)) {
        eat(ctx, TK_COLON);
        const ret = function (ctx) {
          countCounter(ctx);
          startCounter(ctx);
          return recordBindingValue(ctx, cc);
        };
        ret.cls = "punc";
        return ret;
      }
      // Shorthand: `{x}` is sugar for `{x: x}`. Read the key back off the node
      // stack rather than out of `lexeme`: the scanner overwrites `lexeme` on
      // every peek -- including the match() just above and the eat() of the
      // comma that got us here -- so by now it holds anything but the key.
      const key = ctx.state.nodePool[Ast.peek(ctx)];
      assertErr(
        ctx,
        keyIsIdent,
        "Expecting a ':' after record key.",
        key && key.coord || getCoord(ctx),
      );
      // Same counter discipline and node shape as the colon path above, so the
      // desugared binding is indistinguishable from a hand-written `x: x`.
      countCounter(ctx);
      startCounter(ctx);
      Ast.name(ctx, key.elts[0], key.coord);
      countCounter(ctx);
      if (!valueIsComplete(ctx)) {
        // The elided value names a function, so it still owes arguments:
        // `{f 10}` is `{f: f 10}`. Collect them exactly as a `key:` value is
        // collected -- recordBindingValue stops on the same arity rule.
        return recordBindingValue(ctx, cc);
      }
      finishBinding(ctx);
      if (match(ctx, TK_COMMA)) {
        eat(ctx, TK_COMMA);
        const ret = function (ctx) {
          return recordBinding(ctx, cc);
        };
        ret.cls = "punc";
        return ret;
      }
      if (isBindingKeyStart(ctx)) {
        return recordBinding(ctx, cc); // Commas between fields are optional.
      }
      return cc;
    });
  }
  function finishBinding(ctx) {
    Ast.exprs(ctx, ctx.state.exprc);
    stopCounter(ctx);
    Ast.binding(ctx);
  }
  // How many operands the expression at `nid` will consume. Mirrors the arity
  // rule Folder.ident applies when it actually performs the application: a
  // lexicon function takes `arity` (falling back to `length`), and a let-bound
  // lambda -- which name() pushes by nid rather than as an IDENT -- takes one
  // per parameter. Everything else is a value and takes none.
  function exprArity(ctx, nid, depth) {
    depth = depth || 0;
    if (depth > 8) {
      // A self-referential definition (`let f = f..`) would otherwise cycle
      // between the IDENT and the nid it resolves to.
      return 0;
    }
    const n = ctx.state.nodePool[nid];
    if (!n) {
      return 0;
    }
    if (n.tag === "EXPRS" && n.elts.length === 1) {
      // letDef stores a definition's body wrapped in EXPRS, and name() pushes
      // that node by nid, so unwrap to reach the lambda underneath.
      return exprArity(ctx, n.elts[0], depth + 1);
    }
    if (n.tag === "IDENT") {
      const word = Env.findWord(ctx, n.elts[0]);
      if (!word) {
        return 0;
      }
      if (word.nid) {
        // A let-bound name: its arity is its definition's. The shorthand path
        // pushes a bare IDENT, so unlike name() it has not already followed the
        // nid for us.
        return exprArity(ctx, word.nid, depth + 1);
      }
      if (word.cls === "function") {
        return word.arity !== undefined ? word.arity : word.length;
      }
      return 0;
    }
    if (n.tag === "LAMBDA") {
      const params = ctx.state.nodePool[n.elts[0]];
      return params && params.elts ? params.elts.length : 0;
    }
    return 0;
  }
  // Whether the expressions collected for the current binding's value already
  // form one complete expression. Walking them in source order, each expression
  // satisfies one operand and demands `arity` more; the value is complete when
  // nothing is outstanding. `{y: f 10 z}` with `f` of arity 1 settles after
  // `10`, which is what lets the trailing `z` be read as the next field rather
  // than as another argument.
  function valueIsComplete(ctx) {
    const nodeStack = ctx.state.nodeStack;
    const count = ctx.state.exprc;
    let need = 1;
    for (let i = count; i > 0; i--) {
      need += exprArity(ctx, nodeStack[nodeStack.length - i]) - 1;
    }
    return need === 0;
  }
  function recordBindingValue(ctx, cc) {
    assertNoLetDef(ctx);
    // Check for start of next binding before parsing expr
    if (isBindingStart(ctx)) {
      finishBinding(ctx);
      return recordBinding(ctx, cc);
    }
    if (match(ctx, TK_RIGHTBRACE) || emptyInput(ctx) || emptyExpr(ctx)) {
      finishBinding(ctx);
      return cc;
    }
    return expr(ctx, function (ctx) {
      countCounter(ctx);
      if (match(ctx, TK_COMMA)) {
        eat(ctx, TK_COMMA);
        finishBinding(ctx);
        const ret = function (ctx) {
          return recordBinding(ctx, cc);
        };
        ret.cls = "punc";
        return ret;
      }
      if (match(ctx, TK_RIGHTBRACE) || emptyInput(ctx) || emptyExpr(ctx)) {
        finishBinding(ctx);
        return cc;
      }
      if (valueIsComplete(ctx) && isBindingKeyStart(ctx)) {
        // The value has taken every operand its arity calls for, so a key token
        // here starts the next field rather than another argument. Lets the
        // comma be omitted before a shorthand field, as it can be elsewhere.
        finishBinding(ctx);
        return recordBinding(ctx, cc);
      }
      return recordBindingValue(ctx, cc);
    });
  }
  function lambda(ctx, cc) {
    eat(ctx, TK_LEFTANGLE);
    const ret = function (ctx) {
      ctx.state.paramc = 0;
      Env.enterEnv(ctx, "lambda");
      ctx.state.patternNames = new Set(); // Shared by every pattern in the parameter list.
      return params(ctx, TK_COLON, function (ctx) {
        eat(ctx, TK_COLON);
        const ret = function (ctx) {
          return exprsStart(ctx, TK_RIGHTANGLE, function (ctx) {
            eat(ctx, TK_RIGHTANGLE);
            const nid = Ast.pop(ctx); // save body node id for aliased code
            Ast.lambda(ctx, topEnv(ctx), nid);
            Env.exitEnv(ctx);
            return cc;
          });
        };
        ret.cls = "punc";
        return ret;
      });
    };
    return ret;
  }
  function parenExpr(ctx, cc) {
    const coord = getCoord(ctx);
    eat(ctx, TK_LEFTPAREN);
    const ret = function (ctx) {
      return exprsStart(ctx, TK_RIGHTPAREN, function (ctx) {
        eat(ctx, TK_RIGHTPAREN);
        coord.to = getCoord(ctx).to;
        Ast.parenExpr(ctx, coord);
        cc.cls = "punc";
        return cc;
      });
    };
    ret.cls = "punc";
    return ret;
  }
  function list(ctx, cc) {
    eat(ctx, TK_LEFTBRACKET);
    startCounter(ctx);
    const ret = function (ctx) {
      return elements(ctx, function (ctx) {
        eat(ctx, TK_RIGHTBRACKET);
        Ast.list(ctx, ctx.state.exprc);
        stopCounter(ctx);
        cc.cls = "punc";
        return cc;
      });
    };
    ret.cls = "punc";
    return ret;
  }
  function elements(ctx, cc) {
    if (match(ctx, TK_RIGHTBRACKET)) {
      return cc;
    }
    return element(ctx, function (ctx) {
      if (match(ctx, TK_COMMA)) {
        eat(ctx, TK_COMMA);
        const ret = function (ctx) {
          return elements(ctx, cc);
        };
        ret.cls = "punc";
        return ret;
      }
      return function (ctx) {
        return elements(ctx, cc);
      };
    });
  }
  function element(ctx, cc) {
    return expr(ctx, function (ctx) {
      countCounter(ctx);
      return cc(ctx);
    });
  }
  function primaryExpr(ctx, cc) {
    if (match(ctx, TK_NUM)) {
      return number(ctx, cc);
    } else if (match(ctx, TK_STR) || match(ctx, TK_STRPREFIX)) {
      return str(ctx, cc);
    } else if (match(ctx, TK_BOOL)) {
      return bool(ctx, cc);
    } else if (match(ctx, TK_NULL)) {
      return nul(ctx, cc);
    } else if (match(ctx, TK_LEFTBRACE)) {
      return record(ctx, cc);
    } else if (match(ctx, TK_LEFTPAREN)) {
      return parenExpr(ctx, cc);
    } else if (match(ctx, TK_LEFTBRACKET)) {
      return list(ctx, cc);
    } else if (match(ctx, TK_LEFTANGLE)) {
      return lambda(ctx, cc);
    } else if (match(ctx, TK_TAG)) {
      if (lexeme === "tag") {
        return tagExpr(ctx, cc);
      }
      // Regex-matched tag — lexeme is already the tag name
      return tagLiteral(ctx, cc);
    }
    return name(ctx, cc);
  }
  function postfixExpr(ctx, cc) {
    return primaryExpr(ctx, function (ctx) {
      if (match(ctx, TK_POSTOP)) {
        eat(ctx, TK_POSTOP);
        cc.cls = "operator";
        Ast.postfixExpr(ctx, lexeme);
        return cc;
      }
      return cc(ctx);
    });
  }

  function prefixExpr(ctx, cc) {
    if (match(ctx, TK_MINUS)) {
      eat(ctx, TK_MINUS);
      const ret = function (ctx) {
        return postfixExpr(ctx, function (ctx) {
          Ast.prefixExpr(ctx, "NEG");
          return cc;
        });
      };
      ret.cls = "number"; // use number because of convention
      return ret;
    }
    return postfixExpr(ctx, cc);
  }

  function getPrecedence(op) {
    return {
      "": 0,
      OR: 1,
      AND: 2,
      EQ: 3,
      NE: 3,
      LT: 4,
      GT: 4,
      LE: 4,
      GE: 4,
      CONCAT: 5,
      ADD: 5,
      SUB: 5,
      MUL: 6,
      DIV: 6,
      MOD: 6,
      POW: 7
    }[op];
  }

  function binaryExpr(ctx, prevOp, cc) {
    return prefixExpr(ctx, function (ctx) {
      if (match(ctx, TK_BINOP)) {
        eat(ctx, TK_BINOP);
        const ret = function (ctx) {
          let op = Env.findWord(ctx, lexeme).name;
          if (getPrecedence(prevOp) < getPrecedence(op)) {
            return binaryExpr(ctx, op, function (ctx, prevOp) {
              // This continuation's purpose is to construct a right recursive
              // binary expression node. If the previous node is a binary node
              // with equal or higher precedence, then we get here from the left
              // recursive branch below and there is no way to know the current
              // operator unless it gets passed as an argument, which is what
              // prevOp is for.
              if (prevOp !== undefined) {
                op = prevOp;
              }
              Ast.binaryExpr(ctx, op);
              return cc(ctx);
            });
          } else {
            Ast.binaryExpr(ctx, prevOp);
            return binaryExpr(ctx, op, function (ctx, prevOp) {
              if (prevOp !== undefined) {
                op = prevOp;
              }
              return cc(ctx, op);
            });
          }
        };
        ret.cls = "operator";
        return ret;
      }
      return cc(ctx);
    });
  }

  function relationalExpr(ctx, cc) {
    return binaryExpr(ctx, "", function (ctx) {
      return cc(ctx);
    });
  }

  function condExpr(ctx, cc) {
    if (match(ctx, TK_CASE)) {
      return caseExpr(ctx, cc);
    }
    if (match(ctx, TK_IF)) {
      return ifExpr(ctx, cc);
    }
    return relationalExpr(ctx, cc);
  }

  function ifExpr(ctx, cc) {
    eat(ctx, TK_IF);
    const ret = function (ctx) {
      return exprsStart(ctx, TK_THEN, function (ctx) {
        eat(ctx, TK_THEN);
        return exprsStart(ctx, TK_ELSE, function (ctx) {
          eat(ctx, TK_ELSE);
          return expr(ctx, function (ctx) {
            Ast.ifExpr(ctx);
            cc.cls = "keyword";
            return cc;
          });
        });
      });
    };
    ret.cls = "keyword";
    return ret;
  }

  function caseExpr(ctx, cc) {
    eat(ctx, TK_CASE);
    const ret = function (ctx) {
      return exprsStart(ctx, TK_OF, function (ctx) {
        eat(ctx, TK_OF);
        startCounter(ctx);
        return ofClauses(ctx, function (ctx) {
          Ast.caseExpr(ctx, ctx.state.exprc);
          stopCounter(ctx);
          eat(ctx, TK_END);
          cc.cls = "keyword";
          return cc;
        });
      });
    };
    ret.cls = "keyword";
    return ret;
  }

  function ofClauses(ctx, cc) {
    return ofClause(ctx, function (ctx) {
      countCounter(ctx);
      if (!match(ctx, TK_END)) {
        return ofClauses(ctx, cc);
      }
      return cc(ctx);
    });
  }

  function ofClause(ctx, cc) {
    const ret = function (ctx) {
      // Each clause is a scope: the pattern's variables are bound for its value only.
      // finishClause leaves it.
      Env.enterEnv(ctx, "case");
      ctx.state.patternNames = new Set();
      return pattern(ctx, function (ctx) {
        eat(ctx, TK_COLON);
        const ret = function (ctx) {
          startCounter(ctx);
          return ofClauseValue(ctx, function (ctx) {
            return cc(ctx);
          });
        };
        ret.cls = "punc";
        return ret;
      });
    };
    ret.cls = "keyword";
    return ret;
  }
  function finishClause(ctx) {
    Ast.exprs(ctx, ctx.state.exprc);
    stopCounter(ctx);
    Ast.ofClause(ctx);
    Env.exitEnv(ctx);
  }
  // Does the next token begin the NEXT clause's pattern rather than more of this clause's
  // value? A key followed by `:` (`x:`, `1:`, `_:`), or a list/record pattern followed by `:`
  // (`[x y]:`, `{name}:`). The latter needs the bracketed group scanned to its close.
  function isClauseStart(ctx) {
    return isBindingStart(ctx) || isAggregatePatternStart(ctx);
  }
  function isAggregatePatternStart(ctx) {
    if (!match(ctx, TK_LEFTBRACKET) && !match(ctx, TK_LEFTBRACE)) {
      return false;
    }
    // Scan ahead like peekNextToken, restoring the scanner afterwards.
    const savedNextToken = ctx.state.nextToken;
    const savedNextTokenCoord = ctx.state.nextTokenCoord;
    const savedLexeme = lexeme;
    const savedPos = ctx.scan.stream.pos;
    const savedScan = saveScanState(ctx);
    let depth = 0;
    let result = false;
    for (;;) {
      const tk = peek(ctx);
      if (!tk || (depth === 0 && tk === TK_DOT)) {
        break;
      }
      if (tk === TK_LEFTBRACKET || tk === TK_LEFTBRACE) {
        depth++;
      } else if (tk === TK_RIGHTBRACKET || tk === TK_RIGHTBRACE) {
        depth--;
      }
      next(ctx);
      if (depth === 0) {
        result = peek(ctx) === TK_COLON;
        break;
      }
    }
    ctx.state.nextToken = savedNextToken;
    ctx.state.nextTokenCoord = savedNextTokenCoord;
    lexeme = savedLexeme;
    ctx.scan.stream.pos = savedPos;
    restoreScanState(ctx, savedScan);
    return result;
  }
  function ofClauseValue(ctx, cc) {
    if (isClauseStart(ctx) || match(ctx, TK_END) ||
        emptyInput(ctx) || emptyExpr(ctx)) {
      finishClause(ctx);
      return cc;
    }
    return expr(ctx, function (ctx) {
      countCounter(ctx);
      if (match(ctx, TK_COLON)) {
        // The last expr was a pattern (e.g. tag foo), not a value.
        // Pop it, finish current clause, use it as next clause's pattern.
        const patternNode = Ast.pop(ctx);
        ctx.state.exprc--;
        finishClause(ctx);
        countCounter(ctx); // Count finished clause in caseExpr's counter
        // The new clause's scope. Only variable-free patterns (`tag foo`) reach this path;
        // anything binding a variable is caught by isClauseStart and parsed by pattern().
        Env.enterEnv(ctx, "case");
        Ast.push(ctx, patternNode);
        eat(ctx, TK_COLON);
        const ret = function (ctx) {
          startCounter(ctx);
          return ofClauseValue(ctx, cc);
        };
        ret.cls = "punc";
        return ret;
      }
      if (isClauseStart(ctx) || match(ctx, TK_END) ||
          emptyInput(ctx) || emptyExpr(ctx)) {
        finishClause(ctx);
        return cc;
      }
      return ofClauseValue(ctx, cc);
    });
  }

  // A case pattern: a literal, a tag, `_`, a variable, or -- nesting any of these -- a list
  // `[p ...]` (matches exactly that many elements) or a record `{k k: p ...}` (matches any
  // record having those keys). Variables are bound in the clause's scope (see ofClause), so
  // the clause value can refer to them; they stay IDENT nodes for the compiler to bind.
  function pattern(ctx, cc) {
    if (match(ctx, TK_TAG)) {
      if (lexeme === "tag") {
        return tagExpr(ctx, cc);
      }
      return tagLiteral(ctx, cc);
    }
    if (match(ctx, TK_IDENT)) {
      if (lexeme === "_") {
        eat(ctx, TK_IDENT);
        Ast.tag(ctx, "_", getCoord(ctx));
        return cc;
      }
      bindPatternVar(ctx, lexeme);
      return ident(ctx, cc);
    }
    if (match(ctx, TK_LEFTBRACKET)) {
      return listPattern(ctx, cc);
    }
    if (match(ctx, TK_LEFTBRACE)) {
      return recordPattern(ctx, cc);
    }
    if (match(ctx, TK_NUM)) {
      return number(ctx, cc);
    }
    if (match(ctx, TK_BOOL)) {
      return bool(ctx, cc);
    }
    if (match(ctx, TK_NULL)) {
      return nul(ctx, cc);
    }
    return str(ctx, cc);
  }
  function bindPatternVar(ctx, name) {
    // Same entry shape as a lambda parameter (defName): name() resolves it to a plain IDENT.
    // Duplicates are tracked per pattern, not per scope: a `let` pattern may rebind a name
    // an earlier `let` bound.
    const names = ctx.state.patternNames;
    assertErr(
      ctx,
      !names.has(name),
      `Pattern variable '${name}' is bound more than once.`,
      getCoord(ctx),
    );
    names.add(name);
    Env.addWord(ctx, name, { tk: TK_IDENT, cls: "val", name, nid: 0 });
  }
  function listPattern(ctx, cc) {
    eat(ctx, TK_LEFTBRACKET);
    startCounter(ctx);
    const ret = function (ctx) {
      return patternElements(ctx, function (ctx) {
        eat(ctx, TK_RIGHTBRACKET);
        Ast.list(ctx, ctx.state.exprc);
        stopCounter(ctx);
        cc.cls = "punc";
        return cc;
      });
    };
    ret.cls = "punc";
    return ret;
  }
  function patternElements(ctx, cc) {
    if (match(ctx, TK_RIGHTBRACKET)) {
      return cc;
    }
    return pattern(ctx, function (ctx) {
      countCounter(ctx);
      if (match(ctx, TK_COMMA)) {
        eat(ctx, TK_COMMA);
        const ret = function (ctx) {
          return patternElements(ctx, cc);
        };
        ret.cls = "punc";
        return ret;
      }
      return patternElements(ctx, cc);
    });
  }
  function recordPattern(ctx, cc) {
    eat(ctx, TK_LEFTBRACE);
    startCounter(ctx);
    const ret = function (ctx) {
      return patternFields(ctx, function (ctx) {
        eat(ctx, TK_RIGHTBRACE);
        Ast.record(ctx);
        stopCounter(ctx);
        cc.cls = "punc";
        return cc;
      });
    };
    ret.cls = "punc";
    return ret;
  }
  // `k` binds the field to a variable named `k`; `k: p` matches the field against `p`. Either
  // way the result is BINDING(TAG k, <pattern>), the shape record expressions use.
  function patternFields(ctx, cc) {
    if (match(ctx, TK_RIGHTBRACE)) {
      return cc;
    }
    const shorthand = match(ctx, TK_IDENT) && peekNextToken(ctx) !== TK_COLON;
    const name = lexeme;
    return bindingName(ctx, function (ctx) {
      const rest = function (ctx) {
        Ast.binding(ctx);
        countCounter(ctx);
        if (match(ctx, TK_COMMA)) {
          eat(ctx, TK_COMMA);
          const ret = function (ctx) {
            return patternFields(ctx, cc);
          };
          ret.cls = "punc";
          return ret;
        }
        return patternFields(ctx, cc);
      };
      if (shorthand) {
        bindPatternVar(ctx, name);
        Ast.name(ctx, name, getCoord(ctx));
        return rest(ctx);
      }
      eat(ctx, TK_COLON);
      const ret = function (ctx) {
        return pattern(ctx, rest);
      };
      ret.cls = "punc";
      return ret;
    });
  }

  // function thenClause(ctx, cc) {
  //   eat(ctx, TK_THEN);
  //   const ret = function (ctx) {
  //     return exprsStart(ctx, TK_ELSE, function (ctx) {
  //       if (match(ctx, TK_ELSE)) {
  //         return elseClause(ctx, cc);
  //       } else {
  //         return cc(ctx);
  //       }
  //     });
  //   };
  //   ret.cls = "keyword";
  //   return ret;
  // }

  // function elseClause(ctx, cc) {
  //   eat(ctx, TK_ELSE);
  //   const ret = function (ctx) {
  //     return exprsStart(ctx, TK_END, cc);
  //   };
  //   ret.cls = "keyword";
  //   return ret;
  // }

  function expr(ctx, cc) {
    let ret;
    if (match(ctx, TK_LET)) {
      ret = letDef(ctx, cc);
    } else {
      ret = condExpr(ctx, cc);
    }
    return ret;
  }

  function emptyInput(ctx) {
    return peek(ctx) === 0;
  }

  function emptyExpr(ctx) {
    return emptyInput(ctx) ||
      match(ctx, TK_THEN) ||
      match(ctx, TK_ELSE) ||
      match(ctx, TK_OR) ||
      match(ctx, TK_END) ||
      match(ctx, TK_DOT);
  }

  function countCounter(ctx) {
    ctx.state.exprc++;
  }

  function startCounter(ctx) {
    ctx.state.exprcStack.push(ctx.state.exprc);
    ctx.state.exprc = 0;
  }

  function stopCounter(ctx) {
    ctx.state.exprc = ctx.state.exprcStack.pop();
  }

  function exprsStart(ctx, brk, cc) {
    startCounter(ctx);
    return exprs(ctx, brk, cc);
  }

  function exprsFinish(ctx, cc) {
    Ast.exprs(ctx, ctx.state.exprc);
    stopCounter(ctx);
    return cc(ctx);
  }

  function matchBrk(ctx, brk) {
    if (typeof brk === "function") {
      return brk(ctx);
    }
    return match(ctx, brk);
  }

  function exprs(ctx, brk, cc) {
    if (match(ctx, TK_DOT)) { // second dot
      eat(ctx, TK_DOT);
      const ret = function (ctx) {
        return exprsFinish(ctx, cc);
      };
      ret.cls = "punc";
      return ret;
    }
    return expr(ctx, function (ctx) {
      countCounter(ctx);
      let ret;
      if (match(ctx, TK_DOT)) {
        eat(ctx, TK_DOT);
        ret = function (ctx) {
          if (emptyInput(ctx) || emptyExpr(ctx)) {
            return exprsFinish(ctx, cc);
          }
          return exprs(ctx, brk, cc);
        };
        ret.cls = "punc";
        return ret;
      } else if (matchBrk(ctx, brk)) {
        ret = function (ctx) {
          return exprsFinish(ctx, cc);
        };
        ret.cls = "punc";
        return ret;
      } else {
        if (emptyInput(ctx) || emptyExpr(ctx)) {
          return exprsFinish(ctx, cc);
        }
        return exprs(ctx, brk, cc);
      }
    });
  }

  function program(ctx, cc) {
    return exprsStart(ctx, TK_DOT, function (ctx) {
      let nid;
      while (Ast.peek(ctx) !== nid) {
        nid = Ast.pop(ctx);
        folder.fold(ctx, nid); // Fold the exprs on top
      }
      Ast.exprs(ctx, ctx.state.nodeStack.length, true);
      Ast.program(ctx);
      assert(cc === null, "internal error, expecting null continuation");
      return cc;
    });
  }

  window.gcexports.program = program;

  /*

    fn = { head, body }

   */

  function consTag(ctx, cc) {
    eat(ctx, TK_IDENT);
    Ast.tag(ctx, lexeme, getCoord(ctx));
    cc.cls = "val";
    return cc;
  }

  function tagExpr(ctx, cc) {
    eat(ctx, TK_TAG);
    const ret = function (ctx) {
      return consTag(ctx, cc);
    };
    ret.cls = "keyword";
    return ret;
  }

  function tagLiteral(ctx, cc) {
    // Regex-matched tag — single token, lexeme is the tag name
    eat(ctx, TK_TAG);
    Ast.tag(ctx, lexeme, getCoord(ctx));
    cc.cls = "val";
    return cc;
  }

  function letDef(ctx, cc) {
    if (match(ctx, TK_LET)) {
      eat(ctx, TK_LET);
      const ret = function (ctx) {
        if (match(ctx, TK_LEFTBRACKET) || match(ctx, TK_LEFTBRACE)) {
          return letPattern(ctx, cc);
        }
        const ret = defName(ctx, function (ctx) {
          const name = Ast.node(ctx, Ast.pop(ctx)).elts[0];
          // nid=0 means def not finished yet
          Env.addWord(ctx, name, {
            tk: TK_IDENT,
            cls: "function",
            length: 0,
            nid: 0,
            name
          });
          ctx.state.paramc = 0;
          Env.enterEnv(ctx, name); // FIXME need to link to outer env
          return params(ctx, TK_EQUAL, function (ctx) {
            const func = Env.findWord(ctx, topEnv(ctx).name);
            func.length = ctx.state.paramc;
            func.env = topEnv(ctx);
            eat(ctx, TK_EQUAL);
            const ret = function (ctx) {
              return exprsStart(ctx, TK_DOT, function (ctx) {
                const def = Env.findWord(ctx, topEnv(ctx).name);
                def.nid = Ast.peek(ctx); // save node id for aliased code
                Env.exitEnv(ctx);
                Ast.letDef(ctx); // Clean up stack
                return cc;
              });
            };
            ret.cls = "punc";
            return ret;
          });
        });
        ret.cls = "def";
        return ret;
      };
      ret.cls = "keyword";
      return ret;
    }
    return name(ctx, cc);
  }

  // `let [a b] = e..`, `let {name age} = r..`: destructuring. Each variable is bound, like any
  // `let`, to a node the program inlines at every use -- here the part of `e` it names:
  // `VAL(NUM i, e)` for a list element, `VAL(TAG k, e)` for a record field (nested patterns
  // chain them). Irrefutable: a missing part is undefined, as `get` would give.
  function letPattern(ctx, cc) {
    ctx.state.patternNames = new Set();
    return pattern(ctx, function (ctx) {
      const patternNid = Ast.pop(ctx);
      eat(ctx, TK_EQUAL);
      const ret = function (ctx) {
        return exprsStart(ctx, TK_DOT, function (ctx) {
          bindLetPattern(ctx, patternNid, Ast.pop(ctx));
          ctx.state.exprc--; // A definition is not an expression of the program.
          return cc;
        });
      };
      ret.cls = "punc";
      return ret;
    });
  }
  function bindLetPattern(ctx, patternNid, sourceNid, kind = "let") {
    const node = ctx.state.nodePool[patternNid]; // raw: elts stay node ids
    const part = (key) => Ast.intern(ctx, { tag: "VAL", elts: [key, sourceNid] });
    switch (node.tag) {
    case "IDENT": {
      const word = topEnv(ctx).lexicon[node.elts[0]];
      word.nid = sourceNid;
      word.pattern = true; // Not a parameter: Ast.lambda leaves it out.
      break;
    }
    case "LIST":
      node.elts.forEach((elt, i) => {
        bindLetPattern(ctx, elt, part({ tag: "NUM", elts: [String(i)] }), kind);
      });
      break;
    case "RECORD":
      node.elts.forEach((elt) => {
        const [key, value] = ctx.state.nodePool[elt].elts;
        bindLetPattern(ctx, value, part(key), kind);
      });
      break;
    case "TAG":
      if (node.elts[0] === "_") {
        break;
      }
      // Falls through: a tag literal binds nothing and cannot fail to match here.
    default:
      assertErr(ctx, false, `A ${kind} pattern can only bind variables.`, node.coord);
    }
  }

  // TODO add argument for specifying the break token.
  // e.g. TK_EQUAL | TK_VERTICALBAR
  // params(ctx, brk, cc) {..}
  function params(ctx, brk, cc) {
    if (match(ctx, brk)) {
      return cc;
    }
    const ret = function (ctx) {
      // Only lambda parameters may be patterns (see paramPattern).
      const ret = defName(ctx, (ctx) => {
        Ast.pop(ctx); // Throw away name.
        ctx.state.paramc++;
        return params(ctx, brk, cc);
      }, brk === TK_COLON);
      ret.cls = "param";
      return ret;
    };
    ret.cls = "param";
    return ret;
  }

  function topEnv(ctx) {
    return ctx.state.env[ctx.state.env.length - 1];
  }

  window.gcexports.topEnv = topEnv;
  window.gcexports.firstTime = true;
  function parse(stream, state) {
    const ctx = {
      scan: scanner(stream, state.env[0].lexicon),
      state
    };
    let cls;
    let t0;
    try {
      let c;
      while ((c = stream.peek()) && (c === " " || c === "\t")) {
        stream.next();
      }
      // if this is a blank line, treat it as a comment
      if (stream.peek() === undefined) {
        throw new Error("comment");
      }
      // call the continuation and store the next continuation
      if (state.cc === null) {
        next(ctx);
        return "comment";
      }
      t0 = new Date();
      const cc = state.cc = state.cc(ctx, null);
      if (cc) {
        cls = cc.cls;
      }
      if (cc === null) {
        // FIXME make all paths go through a resume function.
        if (state.errors.length > 0) {
          throw new Error(state.errors);
        }
        // `..` ends the program. Text after it was historically ignored, which
        // suited humans keeping scratch notes below their code. It also means a
        // stray `..` mid-program silently discards everything that follows, and
        // the truncated remainder is itself a valid program — so nothing
        // downstream can tell the difference. Generated code has no use for the
        // trailing-text affordance and every use for the diagnostic.
        // Dots are skipped along with whitespace: the empty program `..`
        // finishes with one of its own terminator characters still unread, and
        // a stray extra `.` is not the mistake being caught here. Real code
        // after the terminator always brings a non-dot character with it.
        while ((c = stream.peek()) &&
             (c === " " || c === "\t" || c === "\n" || c === "\r" || c === ".")) {
          stream.next();
        }
        if (stream.peek() !== undefined) {
          assertErr(ctx, false, "Text after end of program.", {
            from: stream.pos,
            to: stream.string.length,
          });
        }
        return Ast.poolToJSON(ctx);
      }
      while ((c = stream.peek()) &&
           (c === " " || c === "\t" || c === "\n")) {
        stream.next();
      }
      if (cc && !stream.peek()) {
        assertErr(ctx, false, "Missing program terminator.", getCoord(ctx));
      }
    } catch (x) {
      // console.log("catch() x=" + x);
      if (x instanceof Error) {
        if (x.message === "comment") {
          cls = x;
        } else {
          console.log("catch() " + redactedStack(x));

          // Add generic "Syntax Error" message if not already handled
          if (!Ast.hasSyntaxError(ctx)) {
            // Create a generic syntax error
            const coord = getCoord(ctx) || { from: 0, to: stream.pos || 0 };
            Ast.error(ctx, "Syntax Error", coord);
          }

          state.cc = null; // done for now.
          return Ast.poolToJSON(ctx);
        }
      } else {
        // throw x
        next(ctx);
        cls = "error";
        console.log("catch() " + redactedStack(x));

        // Add generic "Syntax Error" message for non-Error exceptions too
        if (!Ast.hasSyntaxError(ctx)) {
          const coord = getCoord(ctx) || { from: 0, to: stream.pos || 0 };
          Ast.error(ctx, "Syntax Error", coord);
        }
      }
    }
    const t1 = new Date();
    parseCount++;
    parseTime += t1 - t0;
    window.gcexports.coords = state.coords;
    return cls;
  }

  let lexeme = "";

  function scanner(stream, globalLexicon) {
    return {
      start,
      stream,
      lexeme: function () {
        return lexeme;
      }
    };

    // begin private functions

    function peekCC() {
      return stream.peek() && stream.peek().charCodeAt(0) || 0;
    }

    function nextCC() {
      return stream.peek() && stream.next().charCodeAt(0) || 0;
    }

    function start(ctx) {
      let c;
      lexeme = "";
      while (stream.peek() !== undefined) {
        switch ((c = stream.next().charCodeAt(0))) {
          case 32: // space
          case 9: // tab
          case 10: // new line
          case 13: // carriage return
            c = " ";
            continue;
          case 46: // dot
            if (isNumeric(stream.peek())) {
              return number(c);
            // } else if (stream.peek() === 46) {
            // TODO
            //   stream.next();
            //   lexeme += String.fromCharCode(c);
            //   return TK_DOTDOT;
            }
            lexeme += String.fromCharCode(c);
            return TK_DOT;
          case 44: // comma
            lexeme += String.fromCharCode(c);
            return TK_COMMA;
          case 58: // colon
            lexeme += String.fromCharCode(c);
            return TK_COLON;
          case 61: // equal
            lexeme += String.fromCharCode(c);
            return TK_EQUAL;
          case 40: // left paren
            lexeme += String.fromCharCode(c);
            return TK_LEFTPAREN;
          case 41: // right paren
            lexeme += String.fromCharCode(c);
            return TK_RIGHTPAREN;
          case 45: // dash
            lexeme += String.fromCharCode(c);
            return TK_MINUS;
          case 60: // left angle
            lexeme += String.fromCharCode(c);
            return TK_LEFTANGLE;
          case 62: // right angle
            lexeme += String.fromCharCode(c);
            return TK_RIGHTANGLE;
          case 91: // left bracket
            lexeme += String.fromCharCode(c);
            return TK_LEFTBRACKET;
          case 93: // right bracket
            lexeme += String.fromCharCode(c);
            return TK_RIGHTBRACKET;
          case 123: { // left brace
            lexeme += String.fromCharCode(c);
            const depths = ctx.state.braceDepthStack;
            if (depths.length > 0) {
              depths[depths.length - 1]++; // A record inside `${…}`.
            }
            return TK_LEFTBRACE;
          }
          case 125: { // right brace
            lexeme += String.fromCharCode(c);
            const depths = ctx.state.braceDepthStack;
            if (depths.length > 0) {
              if (depths[depths.length - 1] > 0) {
                depths[depths.length - 1]--; // Closes a record inside `${…}`.
                return TK_RIGHTBRACE;
              }
              return stringSuffix(ctx); // Closes the `${`: back into the template.
            }
            return TK_RIGHTBRACE;
          }
          case CC_DOUBLEQUOTE:
          case CC_SINGLEQUOTE:
          case CC_BACKTICK:
            return string(ctx, c);
          case 47: // slash
            if (stream.peek() && stream.peek().charCodeAt(0) === 42) { // /*
              stream.next(); // consume *
              blockComment();
              continue;
            }
            lexeme += String.fromCharCode(c);
            return c;
          case 94: // caret
          case 42: // asterisk
            lexeme += String.fromCharCode(c);
            return c; // char code is the token id
          default:
            if ((c >= "A".charCodeAt(0) && c <= "Z".charCodeAt(0)) ||
              (c >= "a".charCodeAt(0) && c <= "z".charCodeAt(0)) ||
              (c === "_".charCodeAt(0))) {
              return ident(c);
            } else if (isNumeric(c) || c === ".".charCodeAt(0) && isNumeric(stream.peek())) {
            // lex += String.fromCharCode(c);
            // c = src.charCodeAt(curIndex++);
            // return TK_NUM;
              return number(c);
            } else {
              return 0;
            }
        }
      }

      return 0;
    }

    function isNumeric(c) {
      if (typeof c === "string") {
        c = c.charCodeAt(0);
      }
      return c >= "0".charCodeAt(0) && c <= "9".charCodeAt(0);
    }

    function isHexDigit(ch) {
      return ch !== undefined && /^[0-9a-fA-F]$/.test(ch);
    }

    // 123, 1.23, .123, 2e4, 1.5E-3, 0x1F. `c` is the first char, already consumed.
    // The lexeme is kept as written (it is the NUM node's text), so a form is only
    // consumed when it is complete: `1.` and `1e` leave the `.` and `e` unscanned.
    // No digit separators: `1_000` is `1` then the identifier `_000`.
    function number(c) {
      lexeme += String.fromCharCode(c);
      if (c === "0".charCodeAt(0) && (stream.peek() === "x" || stream.peek() === "X") &&
          isHexDigit(stream.peekAt(1))) {
        lexeme += stream.next();
        while (isHexDigit(stream.peek())) {
          lexeme += stream.next();
        }
        return TK_NUM;
      }
      let seenDot = c === ".".charCodeAt(0);
      for (;;) {
        const ch = stream.peek();
        if (isNumeric(ch)) {
          lexeme += stream.next();
        } else if (ch === "." && !seenDot && isNumeric(stream.peekAt(1))) {
          seenDot = true;
          lexeme += stream.next();
        } else {
          break;
        }
      }
      if (stream.peek() === "e" || stream.peek() === "E") {
        const signed = stream.peekAt(1) === "+" || stream.peekAt(1) === "-";
        if (isNumeric(stream.peekAt(signed ? 2 : 1))) {
          lexeme += stream.next();
          if (signed) {
            lexeme += stream.next();
          }
          while (isNumeric(stream.peek())) {
            lexeme += stream.next();
          }
        }
      }
      return TK_NUM;
    }

    // `abc` --> "abc"
    // `a${x}c` --> concat (concat "a" x) "c"
    function string(ctx, c) {
      const quoteChar = c;
      lexeme += String.fromCharCode(c);
      c = nextCC();
      const inTemplateLiteral = quoteChar === CC_BACKTICK;
      let escaped = false;

      if (inTemplateLiteral) {
        while (
          (c !== quoteChar || escaped) &&
          c !== 0 &&
          !(c === CC_DOLLAR && peekCC() === CC_LEFTBRACE && !escaped)) {
          if (escaped) {
            // Handle escaped characters
            lexeme += String.fromCharCode(c);
            escaped = false;
          } else if (c === 92) { // backslash
            lexeme += String.fromCharCode(c);
            escaped = true;
          } else {
            lexeme += String.fromCharCode(c);
          }
          c = nextCC();
        }
      } else {
        while ((c !== quoteChar || escaped) && c !== 0) {
          if (escaped) {
            // Handle escaped characters
            lexeme += String.fromCharCode(c);
            escaped = false;
          } else if (c === 92) { // backslash
            lexeme += String.fromCharCode(c);
            escaped = true;
          } else {
            lexeme += String.fromCharCode(c);
          }
          c = nextCC();
        }
      }
      const coord = { from: getPos(ctx) - lexeme.length, to: getPos(ctx) };
      assertErr(ctx, c !== 0, `Unterminated string: ${lexeme}`, coord);
      if (quoteChar === CC_BACKTICK && c === CC_DOLLAR &&
          peekCC() === CC_LEFTBRACE && !escaped) {
        nextCC(); // Eat CC_LEFTBRACE
        lexeme = lexeme.substring(1); // Strip off punct.
        // Entering an interpolation. Only now is there a template to return to: pushing for
        // every string (as this did) left a plain `"s"` inside `${…}` on top of the stack, so
        // the closing `}` resumed scanning for `"` instead of the backtick.
        ctx.state.quoteCharStack.push(quoteChar);
        ctx.state.braceDepthStack.push(0);
        return TK_STRPREFIX;
      } else if (c) {
        lexeme = lexeme.substring(1); // Strip off leading quote.
        return TK_STR;
      } else {
        return 0;
      }
    }

    function stringSuffix(ctx) {
      let c;
      const quoteCharStack = ctx.state.quoteCharStack;
      const quoteChar = quoteCharStack[quoteCharStack.length - 1];
      c = nextCC();
      const inTemplateLiteral = quoteChar === CC_BACKTICK;
      let escaped = false;

      if (inTemplateLiteral) {
        while ((c !== quoteChar || escaped) && c !== 0 &&
             !(c === CC_DOLLAR &&
               peekCC() === CC_LEFTBRACE && !escaped)) {
          if (escaped) {
            // Handle escaped characters
            lexeme += String.fromCharCode(c);
            escaped = false;
          } else if (c === 92) { // backslash
            lexeme += String.fromCharCode(c);
            escaped = true;
          } else {
            lexeme += String.fromCharCode(c);
          }
          c = nextCC();
        }
      } else {
        while ((c !== quoteChar || escaped) && c !== 0) {
          if (escaped) {
            // Handle escaped characters
            lexeme += String.fromCharCode(c);
            escaped = false;
          } else if (c === 92) { // backslash
            lexeme += String.fromCharCode(c);
            escaped = true;
          } else {
            lexeme += String.fromCharCode(c);
          }
          c = nextCC();
        }
      }
      if (quoteChar === CC_BACKTICK && c === CC_DOLLAR &&
          peekCC() === CC_LEFTBRACE && !escaped) {
        nextCC(); // Eat brace.
        lexeme = lexeme.substring(1); // Strip off leading brace and trailing brace.
        return TK_STRMIDDLE;
      } else if (c) {
        quoteCharStack.pop();
        ctx.state.braceDepthStack.pop();
        lexeme = lexeme.substring(1); // Strip off leading braces.
        return TK_STRSUFFIX;
      } else {
        return 0;
      }
    }

    function blockComment() {
      let prev = 0;
      let c;
      while ((c = stream.peek())) {
        stream.next();
        const cc = c.charCodeAt(0);
        if (prev === 42 && cc === 47) { // */
          return TK_COMMENT;
        }
        prev = cc;
      }
      return TK_COMMENT; // unterminated comment, treat as consumed
    }

    function ident(c) {
      while ((c >= "A".charCodeAt(0) && c <= "Z".charCodeAt(0)) ||
           (c >= "a".charCodeAt(0) && c <= "z".charCodeAt(0)) ||
           (c === "-".charCodeAt(0)) ||
           (c === "@".charCodeAt(0)) ||
           (c === "+".charCodeAt(0)) ||
           (c === "#".charCodeAt(0)) ||
           (c === "_".charCodeAt(0)) ||
           (c === "~".charCodeAt(0)) ||
           (c >= "0".charCodeAt(0) && c <= "9".charCodeAt(0))) {
        lexeme += String.fromCharCode(c);
        c = stream.peek() ? stream.next().charCodeAt(0) : 0;
      }

      if (c) {
        stream.backUp(1);
      } // otherwise, we are at the end of stream

      let tk = TK_IDENT;
      if (keywords[lexeme]) {
        tk = keywords[lexeme].tk;
      } else if (globalLexicon[lexeme]) {
        tk = globalLexicon[lexeme].tk;
      } else {
        // Check regex-keyed lexicon entries (first match wins)
        for (const key in globalLexicon) {
          if (key.startsWith("^")) {
            try {
              const re = new RegExp(key);
              if (re.test(lexeme)) {
                tk = globalLexicon[key].tk;
                break;
              }
            } catch (e) {
              // Skip invalid regex patterns
            }
          }
        }
      }
      return tk;
    }
  }

  const parser = {
    token: function (stream, state) {
      return parse(stream, state);
    },

    parse,
    program,
    StringStream
  };

  window.gcexports.parse = parser.parse;
  if (window.isSynthetic) {
    // Export in node.
    //    exports.parse = window.gcexports.parse;
    //    exports.StringStream = window.gcexports.StringStream;
    //    exports.program = program;
  }

  return parser;
})(); // end parser
