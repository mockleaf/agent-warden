export interface ExtractedInlineScripts {
  /** 从命令行选项、Here-String 或 Heredoc 中提取出的全部内联脚本源码 */
  sources: string[];
  /** sources 对应在 tokens 中的原始下标，便于调用方跳过已通过语义检查的代码参数 */
  sourceIndices: Set<number>;
  /** 是否属于 JS/TS 运行时（可交给 CodeModeInspector 做词法与语义分析） */
  javascript: boolean;
  /** 未提供内联源码也未指定脚本文件参数时，解释器会从标准输入读取待执行脚本 */
  readsStdin: boolean;
}

/** 只提取明确的内联脚本参数与标准输入脚本入口；不执行脚本，也不把普通脚本文件的数据参数当代码。 */
export class InlineScriptInspector {
  /** tokenizeShellSubcommands 注入 Heredoc 正文时使用的内部标记，避免与真实 CLI 参数（如 node -c）冲突 */
  public static readonly STDIN_MARKER = '__warden_heredoc__';

  private static readonly JS_EXES = new Set(['node', 'nodejs', 'bun', 'tsx', 'ts-node', 'deno']);
  private static readonly NON_JS_EXES = new Set(['python', 'python3', 'ruby', 'php', 'perl']);
  private static readonly JS_VALUED_FLAGS = new Set([
    '-r',
    '-C',
    '--require',
    '--import',
    '--loader',
    '--experimental-loader',
    '--input-type',
    '--conditions',
    '--env-file',
    '--env-file-if-exists',
    '--watch-path',
    '--title',
    '--max-old-space-size',
    '--redirect-warnings',
    '--diagnostic-dir',
    '--cpu-prof-dir',
    '--heap-prof-dir',
    '--test-name-pattern',
    '--preload',
    '--tsconfig',
  ]);
  private static readonly DENO_VALUED_FLAGS = new Set([
    '-c',
    '--config',
    '--ext',
    '--import-map',
    '--lock',
    '--cert',
    '--v8-flags',
    '--conditions',
    '--env-file',
  ]);
  private static readonly REDIR_WITH_TARGET_RE = /^(?:\d*>>?|\d*<|&>>?|\d*>\|)$/;
  private static readonly SELF_CONTAINED_REDIR_RE = /^(?:\d*[<>]&(?:\d+|-)|&>?-|\d*>>?.+|\d*<[^<].*|&>>?.+|\d*>\|.+)$/;

  public static extract(tokens: string[]): { source: string; index: number; javascript: boolean } | null {
    const all = InlineScriptInspector.extractAll(tokens);
    if (!all || all.sources.length === 0) return null;
    const firstIndex = all.sourceIndices.values().next().value ?? 1;
    return { source: all.sources[0], index: firstIndex, javascript: all.javascript };
  }

  public static extractAll(tokens: string[]): ExtractedInlineScripts | null {
    const exe = (tokens[0] ?? '').replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();
    const javascript = InlineScriptInspector.JS_EXES.has(exe);
    if (!javascript && !InlineScriptInspector.NON_JS_EXES.has(exe)) return null;

    const sources: string[] = [];
    const sourceIndices = new Set<number>();
    let hasScriptFile = false;
    let hasInfoOrCheckOnly = false;

    const collectStdinToken = (i: number): number | null => {
      const arg = tokens[i];
      if (arg === InlineScriptInspector.STDIN_MARKER && i + 1 < tokens.length) {
        sources.push(tokens[i + 1]);
        sourceIndices.add(i + 1);
        return i + 1;
      }
      if (arg === '<<<' && i + 1 < tokens.length) {
        sources.push(tokens[i + 1]);
        sourceIndices.add(i + 1);
        return i + 1;
      }
      if (arg.startsWith('<<<') && arg.length > 3) {
        sources.push(arg.slice(3));
        sourceIndices.add(i);
        return i;
      }
      return null;
    };

    const collectRemainingStdinTokens = (startIdx: number) => {
      for (let j = startIdx; j < tokens.length; j++) {
        const nextIdx = collectStdinToken(j);
        if (nextIdx !== null) j = nextIdx;
      }
    };

    if (exe === 'deno') {
      let subIdx = 1;
      while (subIdx < tokens.length) {
        const arg = tokens[subIdx];
        const stdinNext = collectStdinToken(subIdx);
        if (stdinNext !== null) {
          subIdx = stdinNext + 1;
          continue;
        }
        if (InlineScriptInspector.REDIR_WITH_TARGET_RE.test(arg)) {
          subIdx += 2;
          continue;
        }
        if (InlineScriptInspector.SELF_CONTAINED_REDIR_RE.test(arg)) {
          subIdx += 1;
          continue;
        }
        if (arg.startsWith('-')) {
          if (arg === '-V' || arg === '--version' || arg === '-h' || arg === '--help') hasInfoOrCheckOnly = true;
          subIdx += 1;
          continue;
        }
        break;
      }
      const sub = (tokens[subIdx] ?? '').toLowerCase();
      if (sub === 'eval') {
        for (let i = subIdx + 1; i < tokens.length; i++) {
          const arg = tokens[i];
          const stdinNext = collectStdinToken(i);
          if (stdinNext !== null) {
            i = stdinNext;
            continue;
          }
          if (InlineScriptInspector.REDIR_WITH_TARGET_RE.test(arg)) {
            i += 1;
            continue;
          }
          if (InlineScriptInspector.SELF_CONTAINED_REDIR_RE.test(arg)) continue;
          if (arg === '--') {
            if (i + 1 < tokens.length && tokens[i + 1] !== '-') {
              sources.push(tokens[i + 1]);
              sourceIndices.add(i + 1);
            }
            collectRemainingStdinTokens(i + 2);
            break;
          }
          if (InlineScriptInspector.DENO_VALUED_FLAGS.has(arg)) {
            i += 1;
            continue;
          }
          if (arg === '-h' || arg === '--help') {
            hasInfoOrCheckOnly = true;
            continue;
          }
          if (arg === '-') {
            collectRemainingStdinTokens(i + 1);
            break;
          }
          if (arg.startsWith('-')) continue;
          sources.push(arg);
          sourceIndices.add(i);
          collectRemainingStdinTokens(i + 1);
          break;
        }
        return {
          sources,
          sourceIndices,
          javascript: true,
          readsStdin: sources.length === 0 && !hasInfoOrCheckOnly,
        };
      }
      if (sub === 'run') {
        let explicitStdin = false;
        for (let i = subIdx + 1; i < tokens.length; i++) {
          const arg = tokens[i];
          const stdinNext = collectStdinToken(i);
          if (stdinNext !== null) {
            i = stdinNext;
            continue;
          }
          if (InlineScriptInspector.REDIR_WITH_TARGET_RE.test(arg)) {
            i += 1;
            continue;
          }
          if (InlineScriptInspector.SELF_CONTAINED_REDIR_RE.test(arg)) continue;
          if (InlineScriptInspector.DENO_VALUED_FLAGS.has(arg)) {
            i += 1;
            continue;
          }
          if (arg === '-') {
            explicitStdin = true;
            collectRemainingStdinTokens(i + 1);
            break;
          }
          if (arg.startsWith('-')) continue;
          hasScriptFile = true;
          collectRemainingStdinTokens(i + 1);
          break;
        }
        return {
          sources,
          sourceIndices,
          javascript: true,
          readsStdin: sources.length === 0 && explicitStdin && !hasScriptFile && !hasInfoOrCheckOnly,
        };
      }
      collectRemainingStdinTokens(subIdx);
      return { sources, sourceIndices, javascript: true, readsStdin: false };
    }

    const isJsNextEvalFlag = (nextTok: string | undefined): boolean =>
      Boolean(
        nextTok &&
          (nextTok === '-e' ||
            nextTok === '--eval' ||
            nextTok.startsWith('--eval=') ||
            (/^-[epihcv]+$/.test(nextTok) && nextTok.includes('e')))
      );

    for (let i = 1; i < tokens.length; i++) {
      const arg = tokens[i];
      const stdinNext = collectStdinToken(i);
      if (stdinNext !== null) {
        i = stdinNext;
        continue;
      }
      if (InlineScriptInspector.REDIR_WITH_TARGET_RE.test(arg)) {
        i += 1;
        continue;
      }
      if (InlineScriptInspector.SELF_CONTAINED_REDIR_RE.test(arg)) {
        continue;
      }
      if (arg === '--') {
        if (i + 1 < tokens.length && tokens[i + 1] !== '-' && sources.length === 0) {
          hasScriptFile = true;
        }
        collectRemainingStdinTokens(i + 1);
        break;
      }
      if (arg === '-') {
        // 显式 `-` 代表从标准输入读取脚本，不能误判为磁盘脚本文件
        collectRemainingStdinTokens(i + 1);
        break;
      }
      if (!arg.startsWith('-')) {
        if (sources.length === 0) hasScriptFile = true;
        collectRemainingStdinTokens(i + 1);
        break;
      }

      if (javascript) {
        if (InlineScriptInspector.JS_VALUED_FLAGS.has(arg)) {
          i += 1;
          continue;
        }
        if (arg === '-v' || arg === '--version' || arg === '-h' || arg === '--help' || arg === '-c' || arg === '--check') {
          hasInfoOrCheckOnly = true;
          continue;
        }
        if (arg === '--eval' || arg === '--print') {
          if (arg === '--print' && isJsNextEvalFlag(tokens[i + 1])) continue;
          if (i + 1 < tokens.length) {
            sources.push(tokens[i + 1]);
            sourceIndices.add(i + 1);
            i += 1;
          }
          continue;
        }
        if (arg.startsWith('--eval=') || arg.startsWith('--print=')) {
          sources.push(arg.slice(arg.indexOf('=') + 1));
          sourceIndices.add(i);
          continue;
        }
        // 支持组合短参数（如 node -pe "code"、node -ep "code"、node -ipe "code"），避免把 -pe 误截成代码 "e"
        if (/^-[epihcv]+$/.test(arg) && (arg.includes('e') || arg.includes('p'))) {
          if (arg === '-p' && isJsNextEvalFlag(tokens[i + 1])) continue;
          if (i + 1 < tokens.length) {
            sources.push(tokens[i + 1]);
            sourceIndices.add(i + 1);
            i += 1;
          }
          continue;
        }
        if (!/^-[a-zA-Z]+$/.test(arg)) {
          const attached = arg.match(/^-(?:pe|ep|e|p)(.+)$/);
          if (attached) {
            sources.push(attached[1]);
            sourceIndices.add(i);
            continue;
          }
        }
        continue;
      }

      if (exe === 'python' || exe === 'python3') {
        if (arg === '-W' || arg === '-X') {
          i += 1;
          continue;
        }
        if (arg === '-m') {
          hasScriptFile = true;
          collectRemainingStdinTokens(i + 2);
          break;
        }
        if (arg === '-V' || arg === '--version' || arg === '-h' || arg === '--help') {
          hasInfoOrCheckOnly = true;
          continue;
        }
        if (/^-[uBEIOsSvqxdP]*c$/.test(arg) && i + 1 < tokens.length) {
          sources.push(tokens[i + 1]);
          sourceIndices.add(i + 1);
          collectRemainingStdinTokens(i + 2);
          break;
        }
        if (!/^-[a-zA-Z]+$/.test(arg)) {
          const attached = arg.match(/^-[uBEIOsSvqxdP]*c(.+)$/);
          if (attached) {
            sources.push(attached[1]);
            sourceIndices.add(i);
            collectRemainingStdinTokens(i + 1);
            break;
          }
        }
        continue;
      }

      if (exe === 'ruby' || exe === 'perl') {
        const valued = exe === 'ruby'
          ? new Set(['-r', '-I', '-C', '-F', '-K', '-E', '-x'])
          : new Set(['-I', '-M', '-m', '-C', '-F', '-x']);
        if (valued.has(arg)) {
          i += 1;
          continue;
        }
        if (arg === '-v' || arg === '--version' || arg === '-h' || arg === '--help' || arg === '-c') {
          hasInfoOrCheckOnly = true;
          continue;
        }
        const shortCombinedRe = exe === 'perl' ? /^-[npalwvsdf]*[eE]$/ : /^-[npalwvsd]*e$/;
        if (shortCombinedRe.test(arg) && i + 1 < tokens.length) {
          sources.push(tokens[i + 1]);
          sourceIndices.add(i + 1);
          i += 1;
          continue;
        }
        if (!/^-[a-zA-Z]+$/.test(arg)) {
          const attached = arg.match(exe === 'perl' ? /^-[npalwvsdf]*[eE](.+)$/ : /^-[npalwvsd]*e(.+)$/);
          if (attached) {
            sources.push(attached[1]);
            sourceIndices.add(i);
            continue;
          }
        }
        continue;
      }

      if (exe === 'php') {
        if (arg === '-c' || arg === '-d' || arg === '-B' || arg === '-E' || arg === '-F' || arg === '-z') {
          i += 1;
          continue;
        }
        if (arg === '-f' || arg === '--file') {
          hasScriptFile = true;
          collectRemainingStdinTokens(i + 2);
          break;
        }
        if (arg === '-v' || arg === '--version' || arg === '-h' || arg === '--help' || arg === '-l') {
          hasInfoOrCheckOnly = true;
          continue;
        }
        if ((arg === '-r' || arg === '-R' || arg === '--run') && i + 1 < tokens.length) {
          sources.push(tokens[i + 1]);
          sourceIndices.add(i + 1);
          i += 1;
          continue;
        }
        if (arg.startsWith('--run=')) {
          sources.push(arg.slice(6));
          sourceIndices.add(i);
          continue;
        }
        if ((arg.startsWith('-r') || arg.startsWith('-R')) && arg.length > 2 && !/^-[a-zA-Z]+$/.test(arg)) {
          sources.push(arg.slice(2));
          sourceIndices.add(i);
          continue;
        }
      }
    }

    return {
      sources,
      sourceIndices,
      javascript,
      readsStdin: sources.length === 0 && !hasScriptFile && !hasInfoOrCheckOnly,
    };
  }

  /** 保留调用位置，遮住字符串/注释；用于区分打印示例与实际数据库调用。 */
  public static executableText(source: string, javascript = false): string {
    const chunks: string[] = [];
    let plainStart = 0;
    for (let i = 0; i < source.length;) {
      const ch = source[i];
      if (ch === '"' || ch === "'" || ch === '`') {
        chunks.push(source.slice(plainStart, i));
        // 向前读取完整前缀字母（兼容 Python fr"..." / rf"..." 等双前缀）
        const prefix = source.slice(Math.max(0, i - 3), i).match(/[a-zA-Z]+$/)?.[0] ?? '';
        const delimiter = source.slice(i, i + 3) === ch.repeat(3) ? ch.repeat(3) : ch;
        i += delimiter.length;
        const contentStart = i;
        while (i < source.length) {
          if (source[i] === '\\') { i += 2; continue; }
          if (source.startsWith(delimiter, i)) { i += delimiter.length; break; }
          i += 1;
        }
        const content = source.slice(contentStart, i - delimiter.length);
        // 插值表达式（JS 模板、Python f/fr 字符串、Ruby #{...}、PHP ${...}/{$...}）仍可能执行调用，不能当成普通字面量忽略。
        const interpolated =
          ch === '`'
            ? content.includes('${')
            : !javascript &&
              ((/[fF]/.test(prefix) && content.includes('{')) ||
                (ch === '"' && (content.includes('#{') || content.includes('${') || content.includes('{$'))));
        chunks.push(interpolated ? content : '__literal__');
        plainStart = i;
      } else if ((!javascript && ch === '#') || (javascript && source.startsWith('//', i))) {
        chunks.push(source.slice(plainStart, i));
        while (i < source.length && source[i] !== '\n') i += 1;
        chunks.push('\n');
        plainStart = i;
      } else if (javascript && source.startsWith('/*', i)) {
        chunks.push(source.slice(plainStart, i));
        const end = source.indexOf('*/', i + 2);
        i = end === -1 ? source.length : end + 2;
        chunks.push(' ');
        plainStart = i;
      } else {
        i += 1;
      }
    }
    chunks.push(source.slice(plainStart));
    return chunks.join('');
  }

  /** 仅认可无插值、无嵌套调用的字面量输出，其他脚本继续检查。 */
  public static isLiteralOutput(source: string): boolean {
    const executable = InlineScriptInspector.executableText(source);
    // 先压缩空白并逐句判断，避免多层可选空白在超长脚本上产生正则回溯。
    const statements = executable.replace(/[^\S\n]+/g, ' ').split(/[;\n]/).map((s) => s.trim()).filter(Boolean);
    return statements.length > 0 && statements.every((statement) =>
      /^(?:import (?:sqlite3|sys|json)|(?:print|console\.log)\( ?(?:__literal__(?: ?, ?__literal__)*)? ?\))$/.test(statement)
    );
  }
}
