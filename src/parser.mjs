// DSL 词法分析与语法分析。
// 每个 AST 节点带 loc（1 起的行/列）与 stepId（按顶层步骤顺序编号），
// 供降低器在拒绝融合或解释观察顺序时回指源位置。

const KEYWORDS = new Set([
  'workflow',
  'prepare',
  'microtask',
  'timer',
  'await',
  'return',
  'on',
  'cancel',
  'error',
  'undo',
  'cleanup',
  'emit',
  'bounded',
  'within',
]);

function isIdentStart(ch) {
  return /[A-Za-z_]/.test(ch);
}
function isIdentPart(ch) {
  return /[A-Za-z0-9_-]/.test(ch);
}

// 切成词法记号：标识符/关键字、标点、换行。注释与空白被剥离，但换行保留为 NEWLINE。
export function tokenize(source) {
  const text = source.toString();
  const tokens = [];
  let line = 1;
  let col = 1;
  let i = 0;

  const push = (type, value) => tokens.push({ type, value, line, col });

  while (i < text.length) {
    const ch = text[i];
    if (ch === '\n') {
      push('NEWLINE', ch);
      line += 1;
      col = 1;
      i += 1;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i += 1;
      col += 1;
      continue;
    }
    if (ch === '#') {
      while (i < text.length && text[i] !== '\n') {
        i += 1;
        col += 1;
      }
      continue;
    }
    if (ch === ';') {
      push('SEMI', ch);
      i += 1;
      col += 1;
      continue;
    }
    if (ch === '{') {
      push('LBRACE', ch);
      i += 1;
      col += 1;
      continue;
    }
    if (ch === '}') {
      push('RBRACE', ch);
      i += 1;
      col += 1;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const startCol = col;
      let num = '';
      while (i < text.length && /[0-9]/.test(text[i])) {
        num += text[i];
        i += 1;
        col += 1;
      }
      tokens.push({ type: 'NUMBER', value: Number(num), line, col: startCol });
      continue;
    }
    if (isIdentStart(ch)) {
      const startLine = line;
      const startCol = col;
      let word = '';
      while (i < text.length && isIdentPart(text[i])) {
        word += text[i];
        i += 1;
        col += 1;
      }
      const type = KEYWORDS.has(word) ? word : 'IDENT';
      tokens.push({ type, value: word, line: startLine, col: startCol });
      continue;
    }
    const err = new Error(`词法错误：无法识别字符 ${JSON.stringify(ch)}（${line}:${col}）`);
    err.code = 'ORCH_LEX';
    throw err;
  }
  tokens.push({ type: 'EOF', value: '', line, col });
  return tokens;
}

class Parser {
  constructor(tokens) {
    this.tokens = tokens;
    this.pos = 0;
  }

  peek(offset = 0) {
    return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)];
  }

  next() {
    const tok = this.tokens[this.pos];
    if (tok.type !== 'EOF') this.pos += 1;
    return tok;
  }

  expect(type) {
    const tok = this.peek();
    if (tok.type !== type) {
      const err = new Error(
        `语法错误（${tok.line}:${tok.col}）：期望 ${type}，实际得到 ${JSON.stringify(tok.value || tok.type)}`,
      );
      err.code = 'ORCH_PARSE';
      throw err;
    }
    return this.next();
  }

  skipTerminators() {
    while (this.peek().type === 'NEWLINE' || this.peek().type === 'SEMI') {
      this.next();
    }
  }

  // 动作引用：IDENT 或关键字风格的复合名（如 show draft、score-error 写成一个 IDENT）。
  // 这里把“关键字 + IDENT”的常见组合也接受为动作名，例如 `microtask show draft`。
  actionName(allowedLeadKeywords = []) {
    const parts = [];
    const first = this.peek();
    if (first.type === 'IDENT' || allowedLeadKeywords.includes(first.type)) {
      parts.push(this.next().value);
    } else {
      const err = new Error(
        `语法错误（${first.line}:${first.col}）：期望动作名，实际得到 ${JSON.stringify(first.value || first.type)}`,
      );
      err.code = 'ORCH_PARSE';
      throw err;
    }
    while (this.peek().type === 'IDENT') {
      parts.push(this.next().value);
    }
    return { name: parts.join('-'), loc: { line: first.line, col: first.col } };
  }

  // 解析一个 on cancel / on error 的分支体，可能跨多行直到同级下一个顶层步骤或 }。
  branchBody() {
    const actions = [];
    this.skipTerminators();
    // 分支体只允许 undo/cleanup/emit/本地动作；遇到任何顶层步骤关键字即结束。
    const topLevelKeywords = new Set([
      'on', 'prepare', 'microtask', 'timer', 'await', 'return',
    ]);
    // 形如：undo draft; cleanup [bounded within N]
    // 也支持 emit retry。
    while (true) {
      const tok = this.peek();
      if (tok.type === 'RBRACE' || tok.type === 'EOF') break;
      if (topLevelKeywords.has(tok.type)) break;
      const loc = { line: tok.line, col: tok.col };
      if (tok.type === 'undo') {
        this.next();
        const target = this.actionName(['microtask', 'timer']);
        actions.push({ kind: 'undo', target: target.name, loc });
      } else if (tok.type === 'cleanup') {
        this.next();
        let bound = null;
        if (this.peek().type === 'bounded') {
          this.next();
          this.expect('within');
          bound = this.expect('NUMBER').value;
        }
        actions.push({ kind: 'cleanup', bound, loc });
      } else if (tok.type === 'emit') {
        this.next();
        const target = this.actionName();
        actions.push({ kind: 'emit', target: target.name, loc });
      } else if (tok.type === 'IDENT') {
        const target = this.actionName();
        actions.push({ kind: 'local', name: target.name, loc });
      } else {
        const err = new Error(
          `语法错误（${tok.line}:${tok.col}）：分支体内无法识别 ${JSON.stringify(tok.value || tok.type)}`,
        );
        err.code = 'ORCH_PARSE';
        throw err;
      }
      this.skipTerminators();
    }
    return actions;
  }

  parse() {
    this.skipTerminators();
    this.expect('workflow');
    const nameTok = this.expect('IDENT');
    this.skipTerminators();
    this.expect('LBRACE');
    this.skipTerminators();

    const steps = [];
    let stepId = 0;
    while (this.peek().type !== 'RBRACE' && this.peek().type !== 'EOF') {
      const tok = this.peek();
      const loc = { line: tok.line, col: tok.col };

      if (tok.type === 'prepare') {
        this.next();
        const target = this.actionName();
        steps.push({ id: stepId++, kind: 'prepare', name: target.name, loc });
      } else if (tok.type === 'microtask') {
        this.next();
        const target = this.actionName();
        steps.push({ id: stepId++, kind: 'microtask', name: target.name, loc });
      } else if (tok.type === 'timer') {
        this.next();
        const target = this.actionName();
        steps.push({ id: stepId++, kind: 'timer', name: target.name, loc });
      } else if (tok.type === 'await') {
        this.next();
        const target = this.actionName();
        steps.push({ id: stepId++, kind: 'await', name: target.name, loc });
      } else if (tok.type === 'return') {
        this.next();
        const target = this.actionName();
        steps.push({ id: stepId++, kind: 'return', name: target.name, loc });
      } else if (tok.type === 'on') {
        this.next();
        const branchKindTok = this.peek();
        if (branchKindTok.type !== 'cancel' && branchKindTok.type !== 'error') {
          const err = new Error(
            `语法错误（${branchKindTok.line}:${branchKindTok.col}）：on 后只允许 cancel 或 error`,
          );
          err.code = 'ORCH_PARSE';
          throw err;
        }
        const branchKind = this.next().type; // 'cancel' | 'error'
        const body = this.branchBody();
        steps.push({
          id: stepId++,
          kind: branchKind === 'cancel' ? 'on-cancel' : 'on-error',
          actions: body,
          loc,
        });
      } else if (tok.type === 'IDENT') {
        // 裸本地准备步骤：`prepare input` 省略 prepare 关键字时也视作本地准备。
        const target = this.actionName();
        steps.push({ id: stepId++, kind: 'prepare', name: target.name, loc });
      } else {
        const err = new Error(
          `语法错误（${tok.line}:${tok.col}）：无法识别的步骤 ${JSON.stringify(tok.value || tok.type)}`,
        );
        err.code = 'ORCH_PARSE';
        throw err;
      }
      this.skipTerminators();
    }
    this.expect('RBRACE');
    this.skipTerminators();
    this.expect('EOF');

    validate({ name: nameTok.value, steps });
    return { name: nameTok.value, steps, sourceLoc: { line: nameTok.line, col: nameTok.col } };
  }
}

function validate(program) {
  const cancelBranches = program.steps.filter(s => s.kind === 'on-cancel');
  for (const branch of cancelBranches) {
    for (const action of branch.actions) {
      if (action.kind === 'cleanup' && action.bound !== null && action.bound < 1) {
        const err = new Error(
          `语义错误（${action.loc.line}:${action.loc.col}）：bounded within 的界必须是正整数`,
        );
        err.code = 'ORCH_SEMANTIC';
        throw err;
      }
    }
  }
}

export function parse(source) {
  return new Parser(tokenize(source)).parse();
}
