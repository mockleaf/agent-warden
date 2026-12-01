/**
 * 代码沙盒模式（exec / js / node_repl）静态分析结果
 */
export interface CodeModeInspectionResult {
  commands: string[];
  paths: string[];
  /** 是否存在无法静态完整还原的动态终端调用（如含未知环境变量拼接、对象展开覆盖或动态函数返回值） */
  hasUnresolvedDynamicExec: boolean;
  /** 是否存在无法静态完整还原路径的动态底层文件访问 */
  hasUnresolvedDynamicFileAccess: boolean;
}

interface EvaluatedExpr {
  values: string[];
  hasUnknownPart: boolean;
}

type TemplateSegment = { kind: 'lit'; text: string } | { kind: 'expr'; code: string };

type BraceKind = 'block' | 'object' | 'class';

interface JsToken {
  type: 'ident' | 'string' | 'template' | 'punct' | 'other';
  value: string;
  isRawTemplate?: boolean;
  segments?: TemplateSegment[];
  afterControlCloseParen?: boolean;
  afterBlockOrClassCloseBrace?: boolean;
  isTernaryColon?: boolean;
  braceKind?: BraceKind;
  hasNewlineBefore?: boolean;
}

type ModuleKind = 'tools' | 'child_process' | 'fs' | 'vm' | 'module' | 'dynamic_mod';

interface DynamicMemberSource {
  modKind: ModuleKind | 'global';
  keyTokens: JsToken[];
}

interface FnAliasEntry {
  /** 计算属性可能指向多个方法，保留每个候选的操作类型和参数语义。 */
  alternatives?: FnAliasEntry[];
  kind: 'shell' | 'file' | 'patch';
  methodName: string;
  isWriteStdin: boolean;
  forceUnresolved?: boolean;
  preBoundArgGroups?: JsToken[][];
  /** 闭包或循环内的动态下标成员访问，需在执行期按最新变量集合重算方法候选。 */
  dynamicMember?: DynamicMemberSource;
}

interface InheritedScopeContext {
  env: Map<string, EvaluatedExpr>;
  moduleAliases: Map<string, ModuleKind>;
  fnAliases: Map<string, FnAliasEntry>;
  requireFnAliases: Set<string>;
  createRequireAliases: Set<string>;
  evalAliases: Set<string>;
  functionCtorAliases: Set<string>;
  vmExecFnAliases: Set<string>;
}

interface ResolvedCallMatch {
  alternatives?: ResolvedCallMatch[];
  kind: 'shell' | 'file' | 'patch';
  methodName: string;
  openParenIdx: number;
  consumedEndIdx?: number;
  overrideArgTokens?: JsToken[];
  isWriteStdin: boolean;
  forceUnresolved?: boolean;
  callWrapper?: 'direct' | 'call' | 'apply';
  dynamicMember?: DynamicMemberSource;
}

interface DeferredClosureCheck {
  kind: 'shell' | 'file' | 'patch';
  methodName: string;
  argTokens: JsToken[];
  isWriteStdin: boolean;
  forceUnresolved?: boolean;
  callWrapper?: 'direct' | 'call' | 'apply';
  dynamicMember?: DynamicMemberSource;
  isBareRef?: boolean;
  localShadowedVars: ReadonlySet<string>;
}

interface LoopBackEdgeFrame {
  braceDepthAtEntry?: number;
  endStmtIdx?: number;
  mutatedInLoop: Map<string, EvaluatedExpr>;
  deferredCalls: Array<{
    kind: 'shell' | 'file' | 'patch';
    methodName: string;
    argTokens: JsToken[];
    isWriteStdin: boolean;
    forceUnresolved?: boolean;
    callWrapper?: 'direct' | 'call' | 'apply';
    dynamicMember?: DynamicMemberSource;
    isBareRef?: boolean;
    preCallEnv: Map<string, EvaluatedExpr>;
    shadowedVars: Set<string>;
  }>;
}

const REGEX_PRECEDING_PUNCT = new Set([
  '(',
  ',',
  '=',
  ':',
  '[',
  '!',
  '&',
  '|',
  '?',
  '{',
  ';',
  '+',
  '-',
  '*',
  '%',
  '~',
  '^',
  '<',
  '>',
  '===',
  '!==',
  '==',
  '!=',
  '<=',
  '>=',
  '&&',
  '||',
  '??',
  '=>',
  '+=',
  '...',
]);

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'default',
  'else',
  'do',
  'in',
  'of',
  'instanceof',
  'new',
  'typeof',
  'void',
  'delete',
  'await',
  'yield',
]);

/**
 * 代码模式词法与执行顺序感知静态分析器（零 eval、单遍词法分词）：
 * 1. 真实 JS 词法分词（含嵌套模板注释隔离、控制流括号后正则识别、ES6 \u{...} 解码），严格忽略字符串字面量与注释内部的示例代码文本；
 * 2. 按语句出现顺序、循环块遮蔽与闭包生命周期追踪变量、对象字面量、数组字面量以及模块/工具解构别名；
 * 3. 完整覆盖 spawnSync(cmd, args[]) 双参数、fs.rmSync/copyFileSync、.call/.apply/Reflect.apply、解构重赋值与动态 ...spread 覆盖。
 */
export class CodeModeInspector {
  private static readonly CMD_PROP_NAMES = ['CommandLine', 'command', 'cmd', 'chars'];
  private static readonly PATH_PROP_NAMES = [
    'Path',
    'path',
    'file_path',
    'filePath',
    'target_file',
    'TargetFile',
    'AbsolutePath',
    'DirectoryPath',
    'SearchPath',
    'notebook_path',
    'dir_path',
    'destination',
    'dest',
    'source',
    'from',
    'to',
    'glob',
    'include',
    'include_pattern',
  ];

  private static readonly NON_CODE_JSON_META_KEYS = new Set([
    'description',
    'explanation',
    'justification',
    'summary',
    'toolSummary',
    'reason',
    'thought',
    'title',
    'label',
    'cwd',
    'workdir',
    'working_directory',
  ]);

  private static readonly SHELL_METHOD_NAMES = new Set([
    'exec_command',
    'run_command',
    'run_shell_command',
    'run_terminal_cmd',
    'execute_command',
    'execute',
    'write_stdin',
    'bash',
    'shell',
    'exec',
    'execSync',
    'spawn',
    'spawnSync',
    'execFile',
    'execFileSync',
  ]);

  private static readonly SPAWN_ARRAY_ARG_METHODS = new Set([
    'spawn',
    'spawnSync',
    'execFile',
    'execFileSync',
  ]);

  private static readonly STANDALONE_SHELL_FN_NAMES = new Set([
    'exec_command',
    'run_command',
    'run_shell_command',
    'run_terminal_cmd',
    'execute_command',
    'write_stdin',
    'exec',
    'execSync',
    'spawn',
    'spawnSync',
    'execFile',
    'execFileSync',
  ]);

  private static readonly FILE_METHOD_NAMES = new Set([
    'read_file',
    'read_many_files',
    'write_file',
    'edit_file',
    'replace_in_file',
    'read',
    'write',
    'edit',
    'grep',
    'grep_search',
    'readFile',
    'readFileSync',
    'writeFile',
    'writeFileSync',
    'appendFile',
    'appendFileSync',
    'open',
    'openSync',
    'createReadStream',
    'createWriteStream',
    'rm',
    'rmSync',
    'rmdir',
    'rmdirSync',
    'unlink',
    'unlinkSync',
    'copyFile',
    'copyFileSync',
    'cp',
    'cpSync',
    'rename',
    'renameSync',
  ]);

  private static readonly STANDALONE_FILE_FN_NAMES = new Set([
    'read_file',
    'read_many_files',
    'write_file',
    'edit_file',
    'replace_in_file',
    'readFile',
    'readFileSync',
    'writeFile',
    'writeFileSync',
    'appendFile',
    'appendFileSync',
    'open',
    'openSync',
    'createReadStream',
    'createWriteStream',
    'rm',
    'rmSync',
    'rmdir',
    'rmdirSync',
    'unlink',
    'unlinkSync',
    'copyFile',
    'copyFileSync',
    'cp',
    'cpSync',
    'rename',
    'renameSync',
  ]);

  private static readonly DUAL_PATH_FILE_METHODS = new Set([
    'copyFile',
    'copyFileSync',
    'cp',
    'cpSync',
    'rename',
    'renameSync',
  ]);

  private static readonly FS_RECURSIVE_DELETE_METHODS = new Set(['rm', 'rmSync', 'rmdir', 'rmdirSync']);

  /**
   * 从代码模式工具原始输入（纯 JS 代码或外层 JSON 包装对象）提取全部真实调用目标
   */
  public static inspect(rawInput: string): CodeModeInspectionResult {
    const trimmed = rawInput.trim();
    const commands: string[] = [];
    const paths: string[] = [];
    const codeSources: string[] = [];
    let hasUnresolvedDynamicExec = false;
    let hasUnresolvedDynamicFileAccess = false;

    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const obj = JSON.parse(trimmed) as Record<string, unknown>;
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          for (const k of CodeModeInspector.CMD_PROP_NAMES) {
            const v = obj[k];
            if (typeof v === 'string' && v.trim()) commands.push(v);
            else if (Array.isArray(v) && v.every((x) => typeof x === 'string')) commands.push(v.join(' '));
          }
          for (const k of CodeModeInspector.PATH_PROP_NAMES) {
            const v = obj[k];
            if (typeof v === 'string' && v.trim()) paths.push(v);
            else if (Array.isArray(v) && v.every((x) => typeof x === 'string')) paths.push(...(v as string[]));
          }
          for (const [k, val] of Object.entries(obj)) {
            if (
              typeof val === 'string' &&
              val.trim() &&
              !CodeModeInspector.CMD_PROP_NAMES.includes(k) &&
              !CodeModeInspector.PATH_PROP_NAMES.includes(k) &&
              !CodeModeInspector.NON_CODE_JSON_META_KEYS.has(k)
            ) {
              codeSources.push(val);
            }
          }
        }
      } catch {
        codeSources.push(trimmed);
      }
    } else {
      codeSources.push(trimmed);
    }

    const initialQueue: Array<{ code: string; inherited?: InheritedScopeContext }> = codeSources.map((src) => ({
      code: src,
    }));
    let queueHead = 0;
    const MAX_WORKLIST_ITEMS = 512;

    while (queueHead < initialQueue.length) {
      if (queueHead >= MAX_WORKLIST_ITEMS) {
        hasUnresolvedDynamicExec = true;
        hasUnresolvedDynamicFileAccess = true;
        break;
      }
      const item = initialQueue[queueHead++];
      const sub = CodeModeInspector.inspectJsSource(item.code, item.inherited, (nestedCode, ctxSnap) => {
        if (initialQueue.length < MAX_WORKLIST_ITEMS) {
          initialQueue.push({ code: nestedCode, inherited: ctxSnap });
        } else {
          hasUnresolvedDynamicExec = true;
          hasUnresolvedDynamicFileAccess = true;
        }
      });
      commands.push(...sub.commands);
      paths.push(...sub.paths);
      if (sub.hasUnresolvedDynamicExec) hasUnresolvedDynamicExec = true;
      if (sub.hasUnresolvedDynamicFileAccess) hasUnresolvedDynamicFileAccess = true;
    }

    return {
      commands: Array.from(new Set(commands.filter((c) => c.trim().length > 0))),
      paths: Array.from(new Set(paths.filter((p) => p.trim().length > 0))),
      hasUnresolvedDynamicExec,
      hasUnresolvedDynamicFileAccess,
    };
  }

  private static inspectJsSource(
    rawCode: string,
    inherited?: InheritedScopeContext,
    enqueueNestedCode?: (code: string, ctxSnapshot?: InheritedScopeContext) => void
  ): CodeModeInspectionResult {
    const commands: string[] = [];
    const paths: string[] = [];
    let hasUnresolvedDynamicExec = false;
    let hasUnresolvedDynamicFileAccess = false;

    if (rawCode.includes('__warden_oversized_') || rawCode.includes('__WARDEN_OVERSIZED_CMD_')) {
      hasUnresolvedDynamicExec = true;
      hasUnresolvedDynamicFileAccess = true;
    }

    const markUnresolvedCall = (call: FnAliasEntry) => {
      const kind = CodeModeInspector.unresolvedReferenceKind(call);
      if (kind === 'shell' || kind === 'both') hasUnresolvedDynamicExec = true;
      if (kind !== 'shell') hasUnresolvedDynamicFileAccess = true;
    };

    const tokens = CodeModeInspector.tokenizeJs(rawCode);
    const seqEnv = new Map<string, EvaluatedExpr>(inherited ? inherited.env.entries() : []);
    const allTimeEnv = new Map<string, EvaluatedExpr>(inherited ? inherited.env.entries() : []);
    const objEnv = new Map<string, { innerTokens: JsToken[]; tainted: boolean }>();
    const arrEnv = new Map<string, { innerTokens: JsToken[]; tainted: boolean }>();
    const moduleAliases = new Map<string, ModuleKind>(
      inherited
        ? inherited.moduleAliases.entries()
        : [
            ['tools', 'tools'],
            ['child_process', 'child_process'],
            ['fs', 'fs'],
            ['vm', 'vm'],
            ['module', 'module'],
          ]
    );
    const requireFnAliases = new Set<string>(inherited ? inherited.requireFnAliases : ['require']);
    const createRequireAliases = new Set<string>(inherited ? inherited.createRequireAliases : ['createRequire']);
    const evalAliases = new Set<string>(inherited ? inherited.evalAliases : ['eval']);
    const functionCtorAliases = new Set<string>(inherited ? inherited.functionCtorAliases : ['Function']);
    const vmExecFnAliases = new Set<string>(inherited ? inherited.vmExecFnAliases : []);
    const localUserDefinedNames = new Set<string>();
    const localDeclaredFunctions = new Set<string>();
    const fnAliases = new Map<string, FnAliasEntry>(inherited ? inherited.fnAliases.entries() : []);
    const consumedRefTokenIndices = new Set<number>();
    const safeReadObjArrTokenIndices = new Set<number>();
    const safeModuleRefTokens = new Set<JsToken>();
    const inferredModuleParams = new Set<JsToken>();
    const moduleShadowRestores = new Map<number, Map<string, ModuleKind | undefined>>();
    const typeOnlyTokenIndices = new Set<number>();
    const deferredClosures: DeferredClosureCheck[] = [];

    const mergeIntoMap = (map: Map<string, EvaluatedExpr>, key: string, val: EvaluatedExpr) => {
      const prev = map.get(key);
      if (!prev) {
        const overflowed = val.values.length > 16;
        map.set(key, {
          values: val.values.slice(0, 16),
          hasUnknownPart: val.hasUnknownPart || overflowed,
        });
        return;
      }
      const uniqueMerged = Array.from(new Set([...prev.values, ...val.values]));
      const overflowed = uniqueMerged.length > 16;
      map.set(key, {
        values: uniqueMerged.slice(0, 16),
        hasUnknownPart: prev.hasUnknownPart || val.hasUnknownPart || overflowed,
      });
    };

    const snapshotScopeContext = (activeEnv: Map<string, EvaluatedExpr>): InheritedScopeContext => ({
      env: new Map(activeEnv),
      moduleAliases: new Map(moduleAliases),
      fnAliases: new Map(fnAliases),
      requireFnAliases: new Set(requireFnAliases),
      createRequireAliases: new Set(createRequireAliases),
      evalAliases: new Set(evalAliases),
      functionCtorAliases: new Set(functionCtorAliases),
      vmExecFnAliases: new Set(vmExecFnAliases),
    });

    const scheduleNestedCode = (nestedSrc: string, activeEnv: Map<string, EvaluatedExpr>) => {
      const snap = snapshotScopeContext(activeEnv);
      if (enqueueNestedCode) {
        enqueueNestedCode(nestedSrc, snap);
      } else {
        const nested = CodeModeInspector.inspectJsSource(nestedSrc, snap);
        commands.push(...nested.commands);
        paths.push(...nested.paths);
        if (nested.hasUnresolvedDynamicExec) hasUnresolvedDynamicExec = true;
        if (nested.hasUnresolvedDynamicFileAccess) hasUnresolvedDynamicFileAccess = true;
      }
    };

    const inspectNestedTemplateExprs = (tokList: JsToken[], activeEnv: Map<string, EvaluatedExpr>) => {
      for (const tok of tokList) {
        if (tok.type === 'template' && tok.segments) {
          for (const seg of tok.segments) {
            if (seg.kind === 'expr' && seg.code.trim()) {
              scheduleNestedCode(seg.code, activeEnv);
            }
          }
        }
      }
    };

    const evaluateArrayItems = (
      arrTokens: JsToken[],
      lookupVar: (name: string) => EvaluatedExpr
    ): { itemEvals: EvaluatedExpr[]; unresolved: boolean } => {
      let inner: JsToken[] | null = null;
      if (
        arrTokens.length >= 2 &&
        arrTokens[0].type === 'punct' &&
        arrTokens[0].value === '[' &&
        CodeModeInspector.findMatchingBracketOrBrace(arrTokens, 0) === arrTokens.length - 1
      ) {
        inner = arrTokens.slice(1, -1);
      } else if (arrTokens.length === 1 && arrTokens[0].type === 'ident') {
        const stored = arrEnv.get(arrTokens[0].value);
        if (stored && !stored.tainted) {
          inner = stored.innerTokens;
        }
      }
      if (!inner) {
        return { itemEvals: [], unresolved: true };
      }
      if (inner.length === 0) {
        return { itemEvals: [], unresolved: false };
      }
      const groups = CodeModeInspector.splitTopLevelTokens(inner, ',');
      const itemEvals: EvaluatedExpr[] = [];
      let unresolved = false;
      for (const g of groups) {
        if (g.length === 0) continue;
        if (g[0].type === 'punct' && g[0].value === '...') {
          unresolved = true;
          itemEvals.push({ values: ['__warden_dyn__'], hasUnknownPart: true });
          continue;
        }
        const ev = CodeModeInspector.evaluateExprTokens(g, lookupVar);
        if (ev.hasUnknownPart || ev.values.length === 0) {
          unresolved = true;
        }
        itemEvals.push(ev);
      }
      return { itemEvals, unresolved };
    };

    const processResolvedCall = (
      kind: 'shell' | 'file' | 'patch',
      methodName: string,
      rawArgTokens: JsToken[],
      isWriteStdin: boolean,
      lookupVar: (name: string) => EvaluatedExpr,
      callWrapper: 'direct' | 'call' | 'apply' = 'direct',
      allowObjEnvLookup = true
    ) => {
      let effectiveGroups = CodeModeInspector.splitTopLevelTokens(rawArgTokens, ',');

      if (callWrapper === 'call') {
        effectiveGroups = effectiveGroups.slice(1);
      } else if (callWrapper === 'apply') {
        const applyArr = effectiveGroups[1] ?? [];
        if (
          applyArr.length >= 2 &&
          applyArr[0].type === 'punct' &&
          applyArr[0].value === '[' &&
          CodeModeInspector.findMatchingBracketOrBrace(applyArr, 0) === applyArr.length - 1
        ) {
          effectiveGroups = CodeModeInspector.splitTopLevelTokens(applyArr.slice(1, -1), ',');
        } else {
          if (kind === 'shell') hasUnresolvedDynamicExec = true;
          else hasUnresolvedDynamicFileAccess = true;
          return;
        }
      }

      const firstArgTokens = effectiveGroups[0] ?? [];
      if (firstArgTokens.length === 0 || (effectiveGroups.length === 1 && firstArgTokens.length === 0)) {
        return;
      }

      // spawn / spawnSync / execFile / execFileSync(file, args[], options?) 双参数拼接还原
      if (kind === 'shell' && CodeModeInspector.SPAWN_ARRAY_ARG_METHODS.has(methodName)) {
        const firstIsObj =
          firstArgTokens[0]?.type === 'punct' &&
          firstArgTokens[0].value === '{' &&
          firstArgTokens[firstArgTokens.length - 1]?.value === '}';
        if (!firstIsObj) {
          const exeEval = CodeModeInspector.evaluateExprTokens(firstArgTokens, lookupVar);
          let unresolved = exeEval.hasUnknownPart || exeEval.values.length === 0;
          let combinedCmd: EvaluatedExpr = {
            values: exeEval.values.length > 0 ? exeEval.values : ['__warden_dyn__'],
            hasUnknownPart: unresolved,
          };
          const secondArg = effectiveGroups[1] ?? [];
          if (secondArg.length > 0) {
            const secondIsOptionsObj =
              secondArg[0]?.type === 'punct' &&
              secondArg[0].value === '{' &&
              secondArg[secondArg.length - 1]?.value === '}';
            const secondIsNullish =
              secondArg.length === 1 &&
              secondArg[0].type === 'ident' &&
              (secondArg[0].value === 'undefined' || secondArg[0].value === 'null');
            if (!secondIsOptionsObj && !secondIsNullish) {
              const arrRes = evaluateArrayItems(secondArg, lookupVar);
              if (arrRes.unresolved) unresolved = true;
              for (const itemEv of arrRes.itemEvals) {
                const withSpace = CodeModeInspector.concatEvaluated(
                  { values: [' '], hasUnknownPart: false },
                  itemEv
                );
                combinedCmd = CodeModeInspector.concatEvaluated(combinedCmd, withSpace);
              }
              if (combinedCmd.hasUnknownPart) unresolved = true;
            }
          }
          if (exeEval.values.length > 0) {
            for (const cmdVal of combinedCmd.values) {
              commands.push(cmdVal.trim());
            }
          }
          if (unresolved) hasUnresolvedDynamicExec = true;
          return;
        }
      }

      // 支持内联对象字面量 `{ cmd: ... }` 及未被篡改的静态对象常量 `const opts = { cmd: 'ls' }; exec_command(opts)`
      let objectInnerTokens: JsToken[] | null = null;
      if (
        firstArgTokens[0].type === 'punct' &&
        firstArgTokens[0].value === '{' &&
        firstArgTokens[firstArgTokens.length - 1].type === 'punct' &&
        firstArgTokens[firstArgTokens.length - 1].value === '}'
      ) {
        objectInnerTokens = firstArgTokens.slice(1, -1);
      } else if (allowObjEnvLookup && firstArgTokens.length === 1 && firstArgTokens[0].type === 'ident') {
        const storedObj = objEnv.get(firstArgTokens[0].value);
        if (storedObj) {
          if (storedObj.tainted) {
            if (kind === 'shell') hasUnresolvedDynamicExec = true;
            else hasUnresolvedDynamicFileAccess = true;
            return;
          }
          objectInnerTokens = storedObj.innerTokens;
        }
      }

      if (objectInnerTokens !== null) {
        const targetKeys =
          kind === 'shell'
            ? CodeModeInspector.CMD_PROP_NAMES
            : kind === 'patch'
              ? ['patch', 'input', 'diff', 'content', ...CodeModeInspector.PATH_PROP_NAMES]
              : CodeModeInspector.PATH_PROP_NAMES;
        const objRes = CodeModeInspector.evaluateObjectArgTokens(
          objectInnerTokens,
          targetKeys,
          lookupVar,
          isWriteStdin
        );
        if (kind === 'shell') {
          commands.push(...objRes.values);
          if (objRes.unresolved) hasUnresolvedDynamicExec = true;
        } else if (kind === 'patch') {
          for (const v of objRes.values) paths.push(...CodeModeInspector.extractPatchHeaders(v));
          if (objRes.unresolved) hasUnresolvedDynamicFileAccess = true;
        } else {
          paths.push(...objRes.values);
          if (objRes.unresolved) hasUnresolvedDynamicFileAccess = true;
        }
        return;
      }

      const evaluated = CodeModeInspector.evaluateExprTokens(firstArgTokens, lookupVar);
      const unresolved = evaluated.hasUnknownPart || evaluated.values.length === 0;
      if (kind === 'shell') {
        commands.push(...evaluated.values);
        if (unresolved) hasUnresolvedDynamicExec = true;
      } else if (kind === 'patch') {
        for (const v of evaluated.values) paths.push(...CodeModeInspector.extractPatchHeaders(v));
        if (unresolved) hasUnresolvedDynamicFileAccess = true;
      } else {
        paths.push(...evaluated.values);
        if (unresolved) hasUnresolvedDynamicFileAccess = true;

        // copyFileSync(src, dest) / cpSync(src, dest) / renameSync(src, dest) 同时检查第二个目标路径参数
        if (CodeModeInspector.DUAL_PATH_FILE_METHODS.has(methodName) && effectiveGroups[1]?.length) {
          const destEval = CodeModeInspector.evaluateExprTokens(effectiveGroups[1], lookupVar);
          paths.push(...destEval.values);
          if (destEval.hasUnknownPart || destEval.values.length === 0) {
            hasUnresolvedDynamicFileAccess = true;
          }
        }

        // fs.rmSync(target, { recursive: true }) 等递归目录删除同步纳入高危删除命令检查
        if (CodeModeInspector.FS_RECURSIVE_DELETE_METHODS.has(methodName)) {
          const optTokens = effectiveGroups[1] ?? [];
          const hasRecursiveOpt = CodeModeInspector.objectTokensMayEnableRecursive(optTokens, lookupVar);
          if (hasRecursiveOpt) {
            for (const p of evaluated.values) {
              commands.push(`rm -rf ${p}`);
            }
            if (unresolved) {
              hasUnresolvedDynamicExec = true;
            }
          }
        }
      }
    };

    let braceDepth = 0;
    let parenBracketDepth = 0;
    const braceKindStack: BraceKind[] = [];
    const braceEntryPBDepthStack: number[] = [];
    const functionScopes: Array<{
      braceDepthAtEntry?: number;
      closeTokenIdx?: number;
      endTokenIdx?: number;
      params: Set<string>;
      moduleParams?: Set<string>;
    }> = [];
    let pendingFunctionParams: { params: Set<string>; moduleParams?: Set<string>; minBraceIdx: number } | null = null;
    const loopScopes: Array<{
      braceDepthAtEntry?: number;
      endStmtIdx?: number;
      savedSeq: Map<string, EvaluatedExpr | undefined>;
    }> = [];
    let pendingLoopScope: { saved: Map<string, EvaluatedExpr | undefined>; minBraceIdx: number } | null = null;

    const activeLoopFrames: LoopBackEdgeFrame[] = [];
    let pendingLoopBackEdgeMinBrace: number | null = null;
    const deferredDynamicEvals: Array<{ argTokens: JsToken[]; shadowedVars: Set<string> }> = [];

    const pendingEnvUpdates: Array<{
      applyAfterIdx: number;
      varName: string;
      evaluated: EvaluatedExpr;
      overwriteSeq: boolean;
    }> = [];
    let pendingEnvHead = 0;

    // 单遍 O(N) 栈扫描预构建全部 () / [] / {} 配对下标表，彻底消除嵌套括号重复扫描导致的 O(N^2) 阻塞
    const matchingClose = new Int32Array(tokens.length).fill(-1);
    const matchingOpen = new Int32Array(tokens.length).fill(-1);
    const parenStack: number[] = [];
    const bracketStack: number[] = [];
    const braceStack: number[] = [];
    for (let k = 0; k < tokens.length; k++) {
      const tk = tokens[k];
      if (tk.type !== 'punct') continue;
      if (tk.value === '(') parenStack.push(k);
      else if (tk.value === ')' && parenStack.length > 0) {
        const o = parenStack.pop()!;
        matchingClose[o] = k;
        matchingOpen[k] = o;
      } else if (tk.value === '[') bracketStack.push(k);
      else if (tk.value === ']' && bracketStack.length > 0) {
        const o = bracketStack.pop()!;
        matchingClose[o] = k;
        matchingOpen[k] = o;
      } else if (tk.value === '{') braceStack.push(k);
      else if (tk.value === '}' && braceStack.length > 0) {
        const o = braceStack.pop()!;
        matchingClose[o] = k;
        matchingOpen[k] = o;
      }
    }

    const closeIndexOf = (openIdx: number): number =>
      matchingClose[openIdx] >= 0 ? matchingClose[openIdx] : tokens.length;

    const bindingScopeEnds = new Int32Array(tokens.length).fill(tokens.length);
    const bindingScopeStack: number[] = [];
    for (let k = 0; k < tokens.length; k++) {
      if (tokens[k].value === '{' && tokens[k].braceKind !== 'object') bindingScopeStack.push(closeIndexOf(k));
      bindingScopeEnds[k] = bindingScopeStack.at(-1) ?? tokens.length;
      if (bindingScopeStack.at(-1) === k) bindingScopeStack.pop();
    }

    // 预解析顶层 ESM import / export { ... } 声明，并将导入导出子句标记进 consumedRefTokenIndices 以防被误判为裸回调
    for (let p = 0; p < tokens.length; p++) {
      if (tokens[p].type === 'ident' && tokens[p].value === 'export') {
        let eIdx = p + 1;
        if (tokens[eIdx]?.type === 'ident' && tokens[eIdx].value === 'type') eIdx += 1;
        if (tokens[eIdx]?.type === 'punct' && tokens[eIdx].value === '{') {
          const closeExp = closeIndexOf(eIdx);
          let markEnd = closeExp;
          if (tokens[closeExp + 1]?.value === 'from' && tokens[closeExp + 2]?.type === 'string') {
            markEnd = closeExp + 2;
          }
          for (let m = p; m <= Math.min(markEnd, tokens.length - 1); m++) {
            consumedRefTokenIndices.add(m);
          }
          p = markEnd;
          continue;
        }
      }
      if (tokens[p].type === 'ident' && tokens[p].value === 'import' && tokens[p + 1]?.value !== '(' && tokens[p + 1]?.value !== '.') {
        let fromIdx = p + 1;
        while (
          fromIdx < tokens.length &&
          !(tokens[fromIdx].type === 'ident' && tokens[fromIdx].value === 'from' && tokens[fromIdx + 1]?.type === 'string') &&
          tokens[fromIdx].value !== ';'
        ) {
          fromIdx += 1;
        }
        if (tokens[fromIdx]?.value === 'from' && tokens[fromIdx + 1]?.type === 'string') {
          for (let m = p; m <= fromIdx + 1; m++) {
            consumedRefTokenIndices.add(m);
          }
          const spec = tokens[fromIdx + 1].value.replace(/^node:/, '');
          const modKind = CodeModeInspector.classifyModuleSpec(spec);
          const clause = tokens.slice(p + 1, fromIdx);
          for (let c = 0; c < clause.length; c++) {
            if (clause[c].value === '*' && clause[c + 1]?.value === 'as' && clause[c + 2]?.type === 'ident') {
              if (modKind) moduleAliases.set(clause[c + 2].value, modKind);
              else localUserDefinedNames.add(clause[c + 2].value);
              c += 2;
            } else if (clause[c].value === '{') {
              const closeC = CodeModeInspector.findMatchingBracketOrBrace(clause, c);
              const namedItems = CodeModeInspector.splitTopLevelTokens(clause.slice(c + 1, closeC), ',');
              for (const ni of namedItems) {
                const origName = ni[0]?.type === 'ident' ? ni[0].value : '';
                const localName =
                  ni.length >= 3 && ni[1]?.value === 'as' && ni[2]?.type === 'ident'
                    ? ni[2].value
                    : ni.length === 1 && ni[0]?.type === 'ident'
                      ? ni[0].value
                      : '';
                if (!origName || !localName) continue;
                if (modKind === 'module' && origName === 'createRequire') {
                  createRequireAliases.add(localName);
                } else if (modKind === 'vm' && CodeModeInspector.isVmExecMethodName(origName)) {
                  vmExecFnAliases.add(localName);
                } else if (modKind && origName === 'default') {
                  moduleAliases.set(localName, modKind);
                } else if (modKind) {
                  const cls = CodeModeInspector.classifyMethod(origName);
                  if (cls) fnAliases.set(localName, cls);
                  else localUserDefinedNames.add(localName);
                } else {
                  localUserDefinedNames.add(localName);
                }
              }
              c = closeC;
            } else if (clause[c].type === 'ident' && clause[c].value !== 'type' && clause[c].value !== ',') {
              if (modKind) moduleAliases.set(clause[c].value, modKind);
              else localUserDefinedNames.add(clause[c].value);
            }
          }
          p = fromIdx + 1;
        }
      }
    }

    // 预标记纯 TypeScript 编译期类型声明（interface Foo { ... } / type Foo = ... / declare ...），避免方法类型签名误判为运行时调用
    for (let p = 0; p < tokens.length; p++) {
      const pt = tokens[p];
      if (pt.type !== 'ident') continue;
      const prev = tokens[p - 1];
      const isStmtStart =
        !prev ||
        (prev.type === 'punct' && (prev.value === ';' || prev.value === '{' || prev.value === '}')) ||
        (prev.type === 'ident' && (prev.value === 'export' || prev.value === 'declare') && !pt.hasNewlineBefore);
      if (!isStmtStart) continue;

      if (pt.value === 'declare' && tokens[p + 1]?.type === 'ident' && !tokens[p + 1].hasNewlineBefore) {
        const kw = tokens[p + 1].value;
        if (kw === 'interface' || kw === 'type') {
          typeOnlyTokenIndices.add(p);
          consumedRefTokenIndices.add(p);
          continue;
        }
        if (kw === 'class' && tokens[p + 2]?.type === 'ident' && !tokens[p + 2].hasNewlineBefore) {
          const openClassBrace = CodeModeInspector.findTopLevelDeclBodyBrace(tokens, p + 3, closeIndexOf);
          if (openClassBrace >= 0) {
            const closeClassBrace = Math.min(tokens.length - 1, closeIndexOf(openClassBrace));
            for (let m = p; m <= closeClassBrace; m++) {
              typeOnlyTokenIndices.add(m);
              consumedRefTokenIndices.add(m);
            }
            p = closeClassBrace;
            continue;
          }
        }
        if (kw === 'function') {
          let fIdx = p + 2;
          if (tokens[fIdx]?.value === '*') fIdx += 1;
          if (tokens[fIdx]?.type === 'ident') fIdx += 1;
          fIdx = CodeModeInspector.skipOptionalTypeParams(tokens, fIdx, closeIndexOf);
          if (tokens[fIdx]?.value === '(') {
            const closeFP = Math.min(tokens.length - 1, closeIndexOf(fIdx));
            let endDecl = closeFP;
            if (tokens[closeFP + 1]?.value === ':' && !tokens[closeFP + 1].isTernaryColon) {
              endDecl = CodeModeInspector.findTypeAliasEnd(tokens, closeFP + 2, closeIndexOf);
            } else if (tokens[closeFP + 1]?.value === ';') {
              endDecl = closeFP + 1;
            }
            for (let m = p; m <= Math.min(endDecl, tokens.length - 1); m++) {
              typeOnlyTokenIndices.add(m);
              consumedRefTokenIndices.add(m);
            }
            p = Math.min(endDecl, tokens.length - 1);
            continue;
          }
        }
        if ((kw === 'const' || kw === 'let' || kw === 'var') && tokens[p + 2]?.type === 'ident' && !tokens[p + 2].hasNewlineBefore) {
          let endDecl = p + 2;
          if (tokens[p + 3]?.value === ':' && !tokens[p + 3].isTernaryColon) {
            endDecl = CodeModeInspector.findTypeAliasEnd(tokens, p + 4, closeIndexOf);
          } else if (tokens[p + 3]?.value === ';') {
            endDecl = p + 3;
          }
          for (let m = p; m <= Math.min(endDecl, tokens.length - 1); m++) {
            typeOnlyTokenIndices.add(m);
            consumedRefTokenIndices.add(m);
          }
          p = Math.min(endDecl, tokens.length - 1);
          continue;
        }
      }

      if (pt.value === 'interface' && tokens[p + 1]?.type === 'ident' && !tokens[p + 1].hasNewlineBefore) {
        const bracePos = CodeModeInspector.findTopLevelDeclBodyBrace(tokens, p + 2, closeIndexOf);
        if (bracePos >= 0) {
          const closeInterface = closeIndexOf(bracePos);
          for (let m = p; m <= Math.min(closeInterface, tokens.length - 1); m++) {
            typeOnlyTokenIndices.add(m);
            consumedRefTokenIndices.add(m);
          }
          p = Math.min(closeInterface, tokens.length - 1);
          continue;
        }
      }

      if (pt.value === 'type' && tokens[p + 1]?.type === 'ident' && !tokens[p + 1].hasNewlineBefore) {
        const afterTypeParams = CodeModeInspector.skipOptionalTypeParams(tokens, p + 2, closeIndexOf);
        if (tokens[afterTypeParams]?.type === 'punct' && tokens[afterTypeParams].value === '=') {
          const typeEnd = CodeModeInspector.findTypeAliasEnd(tokens, afterTypeParams + 1, closeIndexOf);
          for (let m = p; m <= Math.min(typeEnd, tokens.length - 1); m++) {
            typeOnlyTokenIndices.add(m);
            consumedRefTokenIndices.add(m);
          }
          p = Math.min(typeEnd, tokens.length - 1);
          continue;
        }
      }
    }

    // 预标记所有函数形参列表区间（兼容泛型 <T> 与返回类型注解 (x): Ret =>，仅标记 = 左侧绑定名到 consumedRefTokenIndices）
    const paramTokenIndices = new Set<number>();
    for (let p = 0; p < tokens.length; p++) {
      if (typeOnlyTokenIndices.has(p)) continue;
      const pt = tokens[p];
      if (pt.type === 'ident' && pt.value === 'function') {
        let q = p + 1;
        if (tokens[q]?.type === 'punct' && tokens[q].value === '*') q += 1;
        if (tokens[q]?.type === 'ident') {
          localUserDefinedNames.add(tokens[q].value);
          localDeclaredFunctions.add(tokens[q].value);
          consumedRefTokenIndices.add(q);
          q += 1;
        }
        q = CodeModeInspector.skipOptionalTypeParams(tokens, q, closeIndexOf);
        if (tokens[q]?.type === 'punct' && tokens[q].value === '(') {
          const closeQ = closeIndexOf(q);
          for (let m = q + 1; m < closeQ; m++) paramTokenIndices.add(m);
          CodeModeInspector.markBindingPatternLhsConsumed(tokens, q + 1, closeQ, closeIndexOf, consumedRefTokenIndices);
        }
      } else if (pt.type === 'ident' && pt.value === 'class' && tokens[p + 1]?.type === 'ident') {
        localUserDefinedNames.add(tokens[p + 1].value);
        consumedRefTokenIndices.add(p + 1);
      } else if (pt.type === 'punct' && pt.value === '=>') {
        const closeArrowParen = CodeModeInspector.findArrowParamCloseParen(tokens, p, matchingOpen);
        if (closeArrowParen >= 0) {
          const openQ = matchingOpen[closeArrowParen];
          if (openQ >= 0) {
            for (let m = openQ + 1; m < closeArrowParen; m++) paramTokenIndices.add(m);
            CodeModeInspector.markBindingPatternLhsConsumed(
              tokens,
              openQ + 1,
              closeArrowParen,
              closeIndexOf,
              consumedRefTokenIndices
            );
            for (let m = closeArrowParen + 1; m < p; m++) {
              typeOnlyTokenIndices.add(m);
              consumedRefTokenIndices.add(m);
            }
          }
        } else if (tokens[p - 1]?.type === 'ident' && tokens[p - 2]?.value !== ':') {
          consumedRefTokenIndices.add(p - 1);
        }
      }
    }

    const shadowModuleBinding = (name: string, restoreAt: number, nextMod?: ModuleKind) => {
      if (restoreAt < tokens.length) {
        const saved = moduleShadowRestores.get(restoreAt) ?? new Map<string, ModuleKind | undefined>();
        if (!saved.has(name)) saved.set(name, moduleAliases.get(name));
        moduleShadowRestores.set(restoreAt, saved);
      }
      if (nextMod) moduleAliases.set(name, nextMod);
      else moduleAliases.delete(name);
    };

    /** 统一在循环回边与闭包收敛时按运行期变量环境重算动态方法名与调用参数。 */
    const processDeferredCall = (
      dc: {
        kind: 'shell' | 'file' | 'patch';
        methodName: string;
        argTokens: JsToken[];
        isWriteStdin: boolean;
        forceUnresolved?: boolean;
        callWrapper?: 'direct' | 'call' | 'apply';
        dynamicMember?: DynamicMemberSource;
        isBareRef?: boolean;
      },
      lookup: (name: string) => EvaluatedExpr,
      evalEnv: Map<string, EvaluatedExpr>
    ) => {
      if (dc.dynamicMember) {
        const { modKind, keyTokens } = dc.dynamicMember;
        const ev = CodeModeInspector.evaluateExprTokens(keyTokens, lookup);
        const hasUnknown = ev.hasUnknownPart || ev.values.length === 0;

        // 闭包/循环内变化的方法名可能在后续迭代或调用前切换为 eval / Function / vm.runIn*
        const isEvalLike =
          (modKind === 'global' && (ev.values.includes('eval') || ev.values.includes('Function'))) ||
          (modKind === 'vm' && (ev.values.some((n) => CodeModeInspector.isVmExecMethodName(n)) || hasUnknown));
        if (isEvalLike) {
          if (dc.isBareRef) {
            hasUnresolvedDynamicExec = true;
            hasUnresolvedDynamicFileAccess = true;
          } else {
            let evalGroups = CodeModeInspector.splitTopLevelTokens(dc.argTokens, ',').filter((g) => g.length > 0);
            if (dc.callWrapper === 'call') {
              evalGroups = evalGroups.slice(1);
            } else if (dc.callWrapper === 'apply') {
              const applyArr = evalGroups[1] ?? [];
              if (
                applyArr.length >= 2 &&
                applyArr[0].value === '[' &&
                CodeModeInspector.findMatchingBracketOrBrace(applyArr, 0) === applyArr.length - 1
              ) {
                evalGroups = CodeModeInspector.splitTopLevelTokens(applyArr.slice(1, -1), ',').filter(
                  (g) => g.length > 0
                );
              } else {
                hasUnresolvedDynamicExec = true;
                hasUnresolvedDynamicFileAccess = true;
                evalGroups = [];
              }
            }
            if (hasUnknown || dc.forceUnresolved) {
              hasUnresolvedDynamicExec = true;
              hasUnresolvedDynamicFileAccess = true;
            }
            const targetCodeArg =
              modKind === 'global' && ev.values.includes('Function')
                ? evalGroups[evalGroups.length - 1]
                : evalGroups[0];
            if (targetCodeArg && targetCodeArg.length > 0) {
              const evCode = CodeModeInspector.evaluateExprTokens(targetCodeArg, lookup);
              for (const codeStr of evCode.values) scheduleNestedCode(codeStr, evalEnv);
              if (evCode.hasUnknownPart || evCode.values.length === 0) {
                hasUnresolvedDynamicExec = true;
                hasUnresolvedDynamicFileAccess = true;
              }
            }
          }
        }

        if (modKind === 'vm' || modKind === 'module') return;

        const rawCandidates: Array<FnAliasEntry | null> =
          modKind === 'global'
            ? ev.values.map(CodeModeInspector.classifyStandaloneFnName)
            : ev.values.map(CodeModeInspector.classifyMethod);
        if (hasUnknown && (modKind === 'global' ? rawCandidates.some(Boolean) : modKind !== 'dynamic_mod')) {
          rawCandidates.push(CodeModeInspector.makeDynamicMethodCandidate(modKind));
        }
        const merged = CodeModeInspector.mergeFunctionCandidates(rawCandidates);
        if (!merged) return;

        const candidates = [merged, ...(merged.alternatives ?? [])];
        for (const cand of candidates) {
          if (dc.isBareRef || cand.forceUnresolved || dc.forceUnresolved) {
            markUnresolvedCall(cand);
          }
          if (!dc.isBareRef) {
            processResolvedCall(
              cand.kind,
              cand.methodName,
              dc.argTokens,
              cand.isWriteStdin,
              lookup,
              dc.callWrapper ?? 'direct',
              false
            );
          }
        }
        return;
      }

      if (dc.methodName === '__deferred_noop__') return;
      if (dc.isBareRef || dc.forceUnresolved) {
        markUnresolvedCall(dc);
      }
      if (!dc.isBareRef) {
        processResolvedCall(
          dc.kind,
          dc.methodName,
          dc.argTokens,
          dc.isWriteStdin,
          lookup,
          dc.callWrapper ?? 'direct',
          false
        );
      }
    };

    const recordLoopMutation = (varName: string, evaluated: EvaluatedExpr) => {
      for (const frame of activeLoopFrames) {
        mergeIntoMap(frame.mutatedInLoop, varName, evaluated);
      }
    };

    const flushPoppedLoopFrame = (poppedFrame: LoopBackEdgeFrame) => {
      if (activeLoopFrames.length > 0) {
        const parent = activeLoopFrames[activeLoopFrames.length - 1];
        for (const [k, v] of poppedFrame.mutatedInLoop.entries()) {
          mergeIntoMap(parent.mutatedInLoop, k, v);
        }
        parent.deferredCalls.push(...poppedFrame.deferredCalls);
        return;
      }
      for (const dc of poppedFrame.deferredCalls) {
        const loopLookup = (name: string): EvaluatedExpr => {
          if (dc.shadowedVars.has(name)) {
            return { values: [], hasUnknownPart: true };
          }
          const pre = dc.preCallEnv.get(name);
          const mut = poppedFrame.mutatedInLoop.get(name);
          if (pre && mut) {
            const uniqueMerged = Array.from(new Set([...pre.values, ...mut.values]));
            return {
              values: uniqueMerged.slice(0, 16),
              hasUnknownPart: pre.hasUnknownPart || mut.hasUnknownPart || uniqueMerged.length > 16,
            };
          }
          return mut ?? pre ?? { values: [], hasUnknownPart: true };
        };
        const mergedLoopEnv = new Map(dc.preCallEnv);
        for (const [k, v] of poppedFrame.mutatedInLoop.entries()) {
          mergeIntoMap(mergedLoopEnv, k, v);
        }
        processDeferredCall(dc, loopLookup, mergedLoopEnv);
      }
    };

    const flushDueEnvUpdates = (currentIndex: number) => {
      while (pendingEnvHead < pendingEnvUpdates.length && pendingEnvUpdates[pendingEnvHead].applyAfterIdx <= currentIndex) {
        const item = pendingEnvUpdates[pendingEnvHead++];
        if (item.overwriteSeq) {
          seqEnv.set(item.varName, item.evaluated);
        } else {
          mergeIntoMap(seqEnv, item.varName, item.evaluated);
        }
        mergeIntoMap(allTimeEnv, item.varName, item.evaluated);
        recordLoopMutation(item.varName, item.evaluated);
      }
      if (pendingEnvHead > 64 && pendingEnvHead * 2 >= pendingEnvUpdates.length) {
        pendingEnvUpdates.splice(0, pendingEnvHead);
        pendingEnvHead = 0;
      }
    };

    for (let i = 0; i < tokens.length; i++) {
      for (const [name, previous] of moduleShadowRestores.get(i) ?? []) {
        if (previous) moduleAliases.set(name, previous);
        else moduleAliases.delete(name);
      }
      while (
        functionScopes.length > 0 &&
        functionScopes[functionScopes.length - 1].endTokenIdx !== undefined &&
        i >= (functionScopes[functionScopes.length - 1].endTokenIdx as number)
      ) {
        functionScopes.pop();
      }
      while (
        activeLoopFrames.length > 0 &&
        activeLoopFrames[activeLoopFrames.length - 1].endStmtIdx !== undefined &&
        i >= (activeLoopFrames[activeLoopFrames.length - 1].endStmtIdx as number)
      ) {
        flushDueEnvUpdates(i);
        flushPoppedLoopFrame(activeLoopFrames.pop()!);
      }
      while (
        loopScopes.length > 0 &&
        loopScopes[loopScopes.length - 1].endStmtIdx !== undefined &&
        i >= (loopScopes[loopScopes.length - 1].endStmtIdx as number)
      ) {
        const popped = loopScopes.pop()!;
        for (const [k, prevVal] of popped.savedSeq.entries()) {
          if (prevVal === undefined) seqEnv.delete(k);
          else seqEnv.set(k, prevVal);
        }
      }

      const inFunction = functionScopes.length > 0;
      const deferDynamicMethod = inFunction || activeLoopFrames.length > 0;
      const enclosingFunctionEnd =
        functionScopes.length > 0
          ? (functionScopes[functionScopes.length - 1].closeTokenIdx ??
              functionScopes[functionScopes.length - 1].endTokenIdx ??
              tokens.length)
          : tokens.length;
      const activeShadowedParams = new Set<string>();
      for (const sc of functionScopes) {
        for (const p of sc.params) if (!sc.moduleParams?.has(p)) activeShadowedParams.add(p);
      }

      const seqLookup = (name: string): EvaluatedExpr => {
        if (activeShadowedParams.has(name)) {
          return { values: [], hasUnknownPart: true };
        }
        return seqEnv.get(name) ?? { values: [], hasUnknownPart: true };
      };

      const tok = tokens[i];

      if (typeOnlyTokenIndices.has(i)) {
        if (tok.type === 'punct') {
          if (tok.value === '{') {
            braceDepth += 1;
            braceKindStack.push(tok.braceKind ?? 'object');
            braceEntryPBDepthStack.push(parenBracketDepth);
          } else if (tok.value === '}') {
            braceKindStack.pop();
            braceEntryPBDepthStack.pop();
            braceDepth = Math.max(0, braceDepth - 1);
          } else if (tok.value === '(' || tok.value === '[') {
            parenBracketDepth += 1;
          } else if (tok.value === ')' || tok.value === ']') {
            parenBracketDepth = Math.max(0, parenBracketDepth - 1);
          }
        }
        flushDueEnvUpdates(i);
        continue;
      }

      if (tok.type === 'template') {
        inspectNestedTemplateExprs([tok], seqEnv);
      }

      // 识别 import(...).then(...) Promise 链模块/解构函数别名（兼容下标 ["then"]、模板字符串、拼接、变量及动态表达式模块名）
      if (tok.type === 'ident' && tok.value === 'import' && tokens[i + 1]?.value === '(') {
        const closeImp = closeIndexOf(i + 1);
        if (closeImp > i + 1 && closeImp < tokens.length) {
          const thenStep = CodeModeInspector.readMemberStep(tokens, closeImp + 1, closeIndexOf, seqLookup);
          if (thenStep && thenStep.names.includes('then') && tokens[thenStep.nextIdx]?.value === '(') {
            const impArgSlice = CodeModeInspector.splitTopLevelTokens(tokens.slice(i + 2, closeImp), ',')[0] ?? [];
            const modKind = CodeModeInspector.resolveRequireOrImportArg(impArgSlice, seqLookup);
            if (modKind) {
              let cbIdx = thenStep.nextIdx + 1;
              if (tokens[cbIdx]?.type === 'ident' && tokens[cbIdx].value === 'async') {
                cbIdx += 1;
              }
              if (tokens[cbIdx]?.type === 'ident' && tokens[cbIdx + 1]?.value === '=>') {
                moduleAliases.set(tokens[cbIdx].value, modKind);
                inferredModuleParams.add(tokens[cbIdx]);
                consumedRefTokenIndices.add(cbIdx);
              } else {
                let paramOpen = -1;
                if (tokens[cbIdx]?.type === 'ident' && tokens[cbIdx].value === 'function') {
                  let fIdx = cbIdx + 1;
                  if (tokens[fIdx]?.value === '*') fIdx += 1;
                  if (tokens[fIdx]?.type === 'ident') fIdx += 1;
                  fIdx = CodeModeInspector.skipOptionalTypeParams(tokens, fIdx, closeIndexOf);
                  if (tokens[fIdx]?.value === '(') paramOpen = fIdx;
                } else if (tokens[cbIdx]?.value === '(') {
                  const closeCand = closeIndexOf(cbIdx);
                  if (
                    tokens[closeCand + 1]?.value === '=>' ||
                    (tokens[closeCand + 1]?.value === ':' && !tokens[closeCand + 1].isTernaryColon)
                  ) {
                    paramOpen = cbIdx;
                  }
                }
                if (paramOpen >= 0) {
                  const paramClose = closeIndexOf(paramOpen);
                  for (let m = paramOpen + 1; m < paramClose; m++) paramTokenIndices.add(m);
                  CodeModeInspector.markBindingPatternLhsConsumed(
                    tokens,
                    paramOpen + 1,
                    paramClose,
                    closeIndexOf,
                    consumedRefTokenIndices
                  );
                  const firstParam = CodeModeInspector.splitTopLevelTokens(tokens.slice(paramOpen + 1, paramClose), ',')[0] ?? [];
                  if (firstParam.length >= 1 && firstParam[0].type === 'ident') {
                    moduleAliases.set(firstParam[0].value, modKind);
                    inferredModuleParams.add(firstParam[0]);
                  } else if (
                    firstParam.length >= 2 &&
                    firstParam[0].value === '{' &&
                    (firstParam[firstParam.length - 1].value === '}' || CodeModeInspector.findMatchingBracketOrBrace(firstParam, 0) < firstParam.length)
                  ) {
                    const closePat = CodeModeInspector.findMatchingBracketOrBrace(firstParam, 0);
                    CodeModeInspector.registerDestructuredModuleFns(
                      firstParam.slice(1, closePat),
                      modKind,
                      fnAliases,
                      moduleAliases,
                      createRequireAliases,
                      vmExecFnAliases,
                      seqLookup
                    );
                  }
                }
              }
            }
          }
        }
      }

      // 识别 function [name][<T>](params)[: RetType] { ... }、(params) => ...、catch (err) 与 for/for await/while/do 循环体作用域
      if (tok.type === 'ident' && tok.value === 'function') {
        let pIdx = i + 1;
        if (tokens[pIdx]?.type === 'punct' && tokens[pIdx].value === '*') pIdx += 1;
        if (tokens[pIdx]?.type === 'ident') pIdx += 1;
        pIdx = CodeModeInspector.skipOptionalTypeParams(tokens, pIdx, closeIndexOf);
        if (tokens[pIdx]?.type === 'punct' && tokens[pIdx].value === '(') {
          const closeIdx = closeIndexOf(pIdx);
          const fnBodyRes = CodeModeInspector.findFunctionBodyBraceIdx(tokens, closeIdx, closeIndexOf);
          if (fnBodyRes.returnTypeEndIdx >= closeIdx + 1) {
            for (let m = closeIdx + 1; m <= fnBodyRes.returnTypeEndIdx; m++) {
              typeOnlyTokenIndices.add(m);
              consumedRefTokenIndices.add(m);
            }
          }
          if (fnBodyRes.bodyBraceIdx > closeIdx) {
            pendingFunctionParams = {
              params: CodeModeInspector.extractParamNames(tokens.slice(pIdx + 1, closeIdx)),
              moduleParams: new Set(tokens.slice(pIdx + 1, closeIdx).filter((t) => inferredModuleParams.has(t)).map((t) => t.value)),
              minBraceIdx: fnBodyRes.bodyBraceIdx,
            };
          }
        }
      } else if (tok.type === 'ident' && tok.value === 'catch' && tokens[i + 1]?.value === '(') {
        const closeIdx = closeIndexOf(i + 1);
        CodeModeInspector.markBindingPatternLhsConsumed(tokens, i + 2, closeIdx, closeIndexOf, consumedRefTokenIndices);
        const catchVars = CodeModeInspector.extractParamNames(tokens.slice(i + 2, closeIdx));
        const catchRestoreAt = tokens[closeIdx + 1]?.value === '{' ? closeIndexOf(closeIdx + 1) : tokens.length;
        const saved = new Map<string, EvaluatedExpr | undefined>();
        for (const v of catchVars) {
          saved.set(v, seqEnv.get(v));
          const unk: EvaluatedExpr = { values: [], hasUnknownPart: true };
          seqEnv.set(v, unk);
          mergeIntoMap(allTimeEnv, v, unk);
          shadowModuleBinding(v, catchRestoreAt);
        }
        pendingLoopScope = { saved, minBraceIdx: closeIdx + 1 };
      } else if (tok.type === 'ident' && tok.value === 'while' && tokens[i + 1]?.value === '(') {
        const closeParenIdx = closeIndexOf(i + 1);
        if (tokens[closeParenIdx + 1]?.value === '{') {
          pendingLoopBackEdgeMinBrace = closeParenIdx + 1;
        } else if (tokens[closeParenIdx + 1]?.value !== ';') {
          const bodyEnd = CodeModeInspector.findAssignmentEnd(tokens, closeParenIdx + 1);
          activeLoopFrames.push({ endStmtIdx: bodyEnd + 1, mutatedInLoop: new Map(), deferredCalls: [] });
        }
      } else if (tok.type === 'ident' && tok.value === 'do') {
        if (tokens[i + 1]?.value === '{') {
          pendingLoopBackEdgeMinBrace = i + 1;
        } else {
          const bodyEnd = CodeModeInspector.findAssignmentEnd(tokens, i + 1);
          activeLoopFrames.push({ endStmtIdx: bodyEnd + 1, mutatedInLoop: new Map(), deferredCalls: [] });
        }
      } else if (
        tok.type === 'ident' &&
        tok.value === 'for' &&
        (tokens[i + 1]?.value === '(' || (tokens[i + 1]?.value === 'await' && tokens[i + 2]?.value === '('))
      ) {
        const forOpenParenIdx = tokens[i + 1]?.value === 'await' ? i + 2 : i + 1;
        const closeParenIdx = closeIndexOf(forOpenParenIdx);
        if (tokens[closeParenIdx + 1]?.value === '{') {
          pendingLoopBackEdgeMinBrace = closeParenIdx + 1;
        } else if (tokens[closeParenIdx + 1]?.value !== ';') {
          const bodyEnd = CodeModeInspector.findAssignmentEnd(tokens, closeParenIdx + 1);
          activeLoopFrames.push({ endStmtIdx: bodyEnd + 1, mutatedInLoop: new Map(), deferredCalls: [] });
        }
        const headerTokens = tokens.slice(forOpenParenIdx + 1, closeParenIdx);
        const ofOrInIdx = headerTokens.findIndex(
          (t) => t.type === 'ident' && (t.value === 'of' || t.value === 'in')
        );
        if (ofOrInIdx > 0) {
          const lhsTokens = headerTokens.slice(0, ofOrInIdx);
          const rhsHeaderTokens = headerTokens.slice(ofOrInIdx + 1);
          CodeModeInspector.markBindingPatternLhsConsumed(
            tokens,
            forOpenParenIdx + 1,
            forOpenParenIdx + 1 + ofOrInIdx,
            closeIndexOf,
            consumedRefTokenIndices
          );
          const loopVars = CodeModeInspector.extractAssignedIdents(lhsTokens);
          let iterVal: EvaluatedExpr = { values: [], hasUnknownPart: true };
          if (headerTokens[ofOrInIdx].value === 'of') {
            if (rhsHeaderTokens.length === 1 && rhsHeaderTokens[0].type === 'ident') {
              safeReadObjArrTokenIndices.add(forOpenParenIdx + 1 + ofOrInIdx + 1);
            }
            const arrCheck = evaluateArrayItems(
              rhsHeaderTokens,
              (n) => seqEnv.get(n) ?? { values: [], hasUnknownPart: true }
            );
            const allValues: string[] = [];
            const seenIter = new Set<string>();
            let iterUnknown = arrCheck.unresolved;
            for (const itemEv of arrCheck.itemEvals) {
              if (itemEv.hasUnknownPart || itemEv.values.length === 0) {
                iterUnknown = true;
              }
              for (const v of itemEv.values) {
                if (!seenIter.has(v)) {
                  seenIter.add(v);
                  if (allValues.length < 16) {
                    allValues.push(v);
                  } else {
                    iterUnknown = true;
                  }
                }
              }
            }
            if (allValues.length > 0 || !arrCheck.unresolved) {
              iterVal = {
                values: allValues,
                hasUnknownPart: iterUnknown || allValues.length === 0,
              };
            }
          }
          const forDeclKw =
            lhsTokens[0]?.type === 'ident' &&
            (lhsTokens[0].value === 'const' || lhsTokens[0].value === 'let' || lhsTokens[0].value === 'var')
              ? lhsTokens[0].value
              : '';
          const forBodyRestoreAt =
            forDeclKw === 'var'
              ? enclosingFunctionEnd
              : tokens[closeParenIdx + 1]?.value === '{'
                ? closeIndexOf(closeParenIdx + 1)
                : CodeModeInspector.findAssignmentEnd(tokens, closeParenIdx + 1) + 1;
          const saved = new Map<string, EvaluatedExpr | undefined>();
          for (const v of loopVars) {
            saved.set(v, seqEnv.get(v));
            seqEnv.set(v, iterVal);
            mergeIntoMap(allTimeEnv, v, iterVal);
            if (forDeclKw) {
              shadowModuleBinding(v, forBodyRestoreAt);
            }
          }
          if (tokens[closeParenIdx + 1]?.value === '{') {
            pendingLoopScope = { saved, minBraceIdx: closeParenIdx + 1 };
          } else {
            const bodyEnd = CodeModeInspector.findAssignmentEnd(tokens, closeParenIdx + 1);
            loopScopes.push({ endStmtIdx: bodyEnd + 1, savedSeq: saved });
          }
        }
      } else if (tok.type === 'punct' && tok.value === '=>') {
        const moduleParams = new Set<string>();
        const params = new Set<string>();
        const closeArrowParen = CodeModeInspector.findArrowParamCloseParen(tokens, i, matchingOpen);
        if (closeArrowParen >= 0) {
          const openIdx = matchingOpen[closeArrowParen];
          if (openIdx >= 0) {
            for (const token of tokens.slice(openIdx + 1, closeArrowParen)) {
              if (inferredModuleParams.has(token)) moduleParams.add(token.value);
            }
            for (const p of CodeModeInspector.extractParamNames(tokens.slice(openIdx + 1, closeArrowParen))) {
              params.add(p);
            }
          }
        } else if (tokens[i - 1]?.type === 'ident' && tokens[i - 2]?.value !== ':') {
          params.add(tokens[i - 1].value);
          if (inferredModuleParams.has(tokens[i - 1])) moduleParams.add(tokens[i - 1].value);
        }
        if (tokens[i + 1]?.type === 'punct' && tokens[i + 1].value === '{') {
          pendingFunctionParams = { params, moduleParams, minBraceIdx: i + 1 };
        } else {
          const arrowEnd = CodeModeInspector.findAssignmentEnd(tokens, i + 1);
          functionScopes.push({ endTokenIdx: arrowEnd, params, moduleParams });
        }
      }

      if (tok.type === 'punct' && tok.value === '{') {
        braceDepth += 1;
        braceKindStack.push(tok.braceKind ?? 'block');
        braceEntryPBDepthStack.push(parenBracketDepth);
        if (pendingFunctionParams && i >= pendingFunctionParams.minBraceIdx) {
          functionScopes.push({
            braceDepthAtEntry: braceDepth,
            closeTokenIdx: closeIndexOf(i),
            params: pendingFunctionParams.params,
            moduleParams: pendingFunctionParams.moduleParams,
          });
          pendingFunctionParams = null;
        }
        if (pendingLoopBackEdgeMinBrace !== null && i >= pendingLoopBackEdgeMinBrace) {
          activeLoopFrames.push({ braceDepthAtEntry: braceDepth, mutatedInLoop: new Map(), deferredCalls: [] });
          pendingLoopBackEdgeMinBrace = null;
        }
        if (pendingLoopScope && i >= pendingLoopScope.minBraceIdx) {
          loopScopes.push({ braceDepthAtEntry: braceDepth, savedSeq: pendingLoopScope.saved });
          pendingLoopScope = null;
        }
        // O(1) 查表判断解构赋值 `{ a, ["k"]: b, ...rest } [: Type] = rhs`：仅标记绑定名为已消费，保留默认值与计算键表达式检查
        const closeBrace = closeIndexOf(i);
        const isDeclDestruct =
          tokens[i - 1]?.type === 'ident' &&
          (tokens[i - 1].value === 'const' || tokens[i - 1].value === 'let' || tokens[i - 1].value === 'var');
        let destructEqIdx = -1;
        if (closeBrace < tokens.length && tokens[closeBrace + 1]?.type === 'punct') {
          if (tokens[closeBrace + 1].value === '=') {
            destructEqIdx = closeBrace + 1;
          } else if (isDeclDestruct && tokens[closeBrace + 1].value === ':' && !tokens[closeBrace + 1].isTernaryColon) {
            const afterType = CodeModeInspector.skipTypeAnnotationBeforeAssign(tokens, closeBrace + 1, closeIndexOf);
            if (afterType > closeBrace + 1 && tokens[afterType]?.value === '=') {
              for (let m = closeBrace + 1; m < afterType; m++) {
                typeOnlyTokenIndices.add(m);
                consumedRefTokenIndices.add(m);
              }
              destructEqIdx = afterType;
            }
          }
        }
        if (destructEqIdx >= 0) {
          const patternTokens = tokens.slice(i + 1, closeBrace);
          for (let m = i + 1; m <= destructEqIdx; m++) paramTokenIndices.add(m);
          CodeModeInspector.markBindingPatternLhsConsumed(tokens, i + 1, closeBrace, closeIndexOf, consumedRefTokenIndices);
          const rhsEnd = CodeModeInspector.findAssignmentEnd(tokens, destructEqIdx + 1);
          const rhsTokens = tokens.slice(destructEqIdx + 1, rhsEnd);
          const rhsMod = CodeModeInspector.resolveModuleSource(rhsTokens, moduleAliases, requireFnAliases, seqLookup);
          if (rhsMod) {
            for (const token of rhsTokens) safeModuleRefTokens.add(token);
            CodeModeInspector.registerDestructuredModuleFns(
              patternTokens,
              rhsMod,
              fnAliases,
              moduleAliases,
              createRequireAliases,
              vmExecFnAliases,
              seqLookup,
              deferDynamicMethod
            );
          }
          const applyIdx = Math.max(destructEqIdx, rhsEnd - 1);
          for (const v of CodeModeInspector.extractDestructuredTargetIdents(patternTokens)) {
            if (
              isDeclDestruct &&
              !fnAliases.has(v) &&
              !moduleAliases.has(v) &&
              !createRequireAliases.has(v) &&
              !vmExecFnAliases.has(v)
            ) {
              localUserDefinedNames.add(v);
            }
            const unk: EvaluatedExpr = { values: [], hasUnknownPart: true };
            pendingEnvUpdates.push({ applyAfterIdx: applyIdx, varName: v, evaluated: unk, overwriteSeq: true });
            objEnv.delete(v);
            arrEnv.delete(v);
          }
        }
        flushDueEnvUpdates(i);
        continue;
      }
      if (tok.type === 'punct' && tok.value === '}') {
        flushDueEnvUpdates(i);
        while (
          functionScopes.length > 0 &&
          functionScopes[functionScopes.length - 1].braceDepthAtEntry === braceDepth
        ) {
          functionScopes.pop();
        }
        while (
          activeLoopFrames.length > 0 &&
          activeLoopFrames[activeLoopFrames.length - 1].braceDepthAtEntry === braceDepth
        ) {
          flushPoppedLoopFrame(activeLoopFrames.pop()!);
        }
        while (
          loopScopes.length > 0 &&
          loopScopes[loopScopes.length - 1].braceDepthAtEntry === braceDepth
        ) {
          const popped = loopScopes.pop()!;
          for (const [k, prevVal] of popped.savedSeq.entries()) {
            if (prevVal === undefined) seqEnv.delete(k);
            else seqEnv.set(k, prevVal);
          }
        }
        braceKindStack.pop();
        braceEntryPBDepthStack.pop();
        braceDepth = Math.max(0, braceDepth - 1);
        continue;
      }

      if (tok.type === 'punct') {
        if (tok.value === '(' || tok.value === '[') {
          parenBracketDepth += 1;
        } else if (tok.value === ')' || tok.value === ']') {
          parenBracketDepth = Math.max(0, parenBracketDepth - 1);
        }
      }

      // 数组解构赋值 `[cmd] [: Type] = rhs`（严格仅限声明词或语句边界后，绝不把普通下标赋值 `obj[cmd] = 1` 误判为数组解构）
      if (tok.type === 'punct' && tok.value === '[') {
        const prev = tokens[i - 1];
        const isDeclArr =
          prev?.type === 'ident' && (prev.value === 'const' || prev.value === 'let' || prev.value === 'var');
        const canBePattern =
          !prev ||
          isDeclArr ||
          (prev.type === 'punct' &&
            (prev.value === ';' || prev.value === ',' || prev.value === '(' || prev.value === '{' || prev.value === '}'));
        if (canBePattern) {
          const closeBracket = closeIndexOf(i);
          let arrEqIdx = -1;
          if (closeBracket < tokens.length && tokens[closeBracket + 1]?.type === 'punct') {
            if (tokens[closeBracket + 1].value === '=') {
              arrEqIdx = closeBracket + 1;
            } else if (isDeclArr && tokens[closeBracket + 1].value === ':' && !tokens[closeBracket + 1].isTernaryColon) {
              const afterType = CodeModeInspector.skipTypeAnnotationBeforeAssign(tokens, closeBracket + 1, closeIndexOf);
              if (afterType > closeBracket + 1 && tokens[afterType]?.value === '=') {
                for (let m = closeBracket + 1; m < afterType; m++) {
                  typeOnlyTokenIndices.add(m);
                  consumedRefTokenIndices.add(m);
                }
                arrEqIdx = afterType;
              }
            }
          }
          if (arrEqIdx >= 0) {
            const patternTokens = tokens.slice(i + 1, closeBracket);
            for (let m = i + 1; m <= arrEqIdx; m++) paramTokenIndices.add(m);
            CodeModeInspector.markBindingPatternLhsConsumed(
              tokens,
              i + 1,
              closeBracket,
              closeIndexOf,
              consumedRefTokenIndices
            );
            const rhsEnd = CodeModeInspector.findAssignmentEnd(tokens, arrEqIdx + 1);
            const applyIdx = Math.max(arrEqIdx, rhsEnd - 1);
            for (const v of CodeModeInspector.extractAssignedIdents(patternTokens)) {
              if (isDeclArr) localUserDefinedNames.add(v);
              const unk: EvaluatedExpr = { values: [], hasUnknownPart: true };
              pendingEnvUpdates.push({ applyAfterIdx: applyIdx, varName: v, evaluated: unk, overwriteSeq: true });
              objEnv.delete(v);
              arrEnv.delete(v);
            }
          }
        }
      }

      // 严格仅在直接位于 class 体或 object 字面量顶层（不在嵌套 () / [] 内）且满足方法前导符（含 @decorator / abstract）时检查方法声明头
      const enclosingBraceKind = braceKindStack[braceKindStack.length - 1];
      const directlyInEnclosingBrace =
        braceEntryPBDepthStack.length > 0 &&
        parenBracketDepth === braceEntryPBDepthStack[braceEntryPBDepthStack.length - 1];
      if (
        tok.type === 'ident' &&
        directlyInEnclosingBrace &&
        (enclosingBraceKind === 'class' || enclosingBraceKind === 'object') &&
        CodeModeInspector.hasValidMethodLead(tokens, i, matchingOpen, enclosingBraceKind === 'class')
      ) {
        const methodOpenParen = CodeModeInspector.skipOptionalTypeParams(tokens, i + 1, closeIndexOf);
        if (tokens[methodOpenParen]?.type === 'punct' && tokens[methodOpenParen].value === '(') {
          const closeMethodParen = closeIndexOf(methodOpenParen);
          const methodHeader = CodeModeInspector.inspectMethodDefinitionHeader(
            tokens,
            i,
            methodOpenParen,
            closeMethodParen,
            enclosingBraceKind,
            closeIndexOf,
            matchingOpen
          );
          if (methodHeader) {
            consumedRefTokenIndices.add(i);
            for (let m = methodOpenParen + 1; m < closeMethodParen; m++) paramTokenIndices.add(m);
            CodeModeInspector.markBindingPatternLhsConsumed(
              tokens,
              methodOpenParen + 1,
              closeMethodParen,
              closeIndexOf,
              consumedRefTokenIndices
            );
            if (methodHeader.bodyBraceIdx > closeMethodParen) {
              for (let m = closeMethodParen + 1; m < methodHeader.bodyBraceIdx; m++) {
                typeOnlyTokenIndices.add(m);
                consumedRefTokenIndices.add(m);
              }
              pendingFunctionParams = {
                params: CodeModeInspector.extractParamNames(tokens.slice(methodOpenParen + 1, closeMethodParen)),
                minBraceIdx: methodHeader.bodyBraceIdx,
              };
            } else if (methodHeader.overloadEndIdx >= closeMethodParen + 1) {
              for (let m = closeMethodParen + 1; m <= methodHeader.overloadEndIdx; m++) {
                typeOnlyTokenIndices.add(m);
                consumedRefTokenIndices.add(m);
              }
            }
            flushDueEnvUpdates(i);
            continue;
          }
        }
      }

      // 检测对象/数组原地篡改与 Object.assign 模块浅拷贝（如 opts.cmd = ...、Object.assign(copy, tools)）
      if (
        tok.type === 'ident' &&
        (objEnv.has(tok.value) || arrEnv.has(tok.value)) &&
        tokens[i + 1]?.type === 'punct' &&
        (tokens[i + 1].value === '.' || tokens[i + 1].value === '[' || tokens[i + 1].value === '?.')
      ) {
        const storedObj = objEnv.get(tok.value);
        if (storedObj) storedObj.tainted = true;
        const storedArr = arrEnv.get(tok.value);
        if (storedArr) storedArr.tainted = true;
      }
      if (tok.type === 'ident' && tok.value === 'Object') {
        const assignStep = CodeModeInspector.readMemberStep(tokens, i + 1, closeIndexOf, seqLookup);
        if (assignStep && assignStep.names.includes('assign') && tokens[assignStep.nextIdx]?.value === '(') {
          const closeAssign = closeIndexOf(assignStep.nextIdx);
          const assignArgs = CodeModeInspector.splitTopLevelTokens(
            tokens.slice(assignStep.nextIdx + 1, closeAssign),
            ','
          );
          const firstTarget = assignArgs[0]?.[0];
          if (assignArgs[0]?.length === 1 && firstTarget?.type === 'ident') {
            const storedObj = objEnv.get(firstTarget.value);
            if (storedObj) storedObj.tainted = true;
            for (let aIdx = 1; aIdx < assignArgs.length; aIdx++) {
              const copiedMod = CodeModeInspector.resolveModuleSource(
                assignArgs[aIdx],
                moduleAliases,
                requireFnAliases,
                seqLookup
              );
              if (copiedMod) {
                moduleAliases.set(firstTarget.value, copiedMod);
                for (const token of assignArgs[aIdx]) safeModuleRefTokens.add(token);
                break;
              }
            }
          }
        }
      }

      // 处理变量声明与顺序重赋值（兼容 TS 类型注解 `const x: Type = ...` 及 `a = b = c = expr` 链式赋值线性收敛）
      const isDeclVarLead =
        tokens[i - 1]?.type === 'ident' &&
        (tokens[i - 1].value === 'const' || tokens[i - 1].value === 'let' || tokens[i - 1].value === 'var');
      let varOpIdx = -1;
      if (
        !paramTokenIndices.has(i) &&
        tok.type === 'ident' &&
        tokens[i - 1]?.value !== '.' &&
        tokens[i - 1]?.value !== '?.'
      ) {
        if (tokens[i + 1]?.type === 'punct' && (tokens[i + 1].value === '=' || tokens[i + 1].value === '+=')) {
          varOpIdx = i + 1;
        } else if (
          isDeclVarLead &&
          tokens[i + 1]?.type === 'punct' &&
          tokens[i + 1].value === ':' &&
          !tokens[i + 1].isTernaryColon
        ) {
          const afterType = CodeModeInspector.skipTypeAnnotationBeforeAssign(tokens, i + 1, closeIndexOf);
          if (afterType > i + 1) {
            for (let m = i + 1; m < afterType; m++) {
              typeOnlyTokenIndices.add(m);
              consumedRefTokenIndices.add(m);
            }
            if (tokens[afterType]?.type === 'punct' && tokens[afterType].value === '=') {
              varOpIdx = afterType;
            } else {
              localUserDefinedNames.add(tok.value);
              consumedRefTokenIndices.add(i);
              const restoreAt = tokens[i - 1].value === 'var' ? enclosingFunctionEnd : bindingScopeEnds[i];
              shadowModuleBinding(tok.value, restoreAt);
            }
          }
        } else if (
          isDeclVarLead &&
          (tokens[i + 1]?.value === ';' || tokens[i + 1]?.value === ',' || tokens[i + 1]?.hasNewlineBefore)
        ) {
          // 无初始化局部声明（如 let module;）同样遮蔽同名内置模块别名，避免后续读取被误判为模块逃逸
          localUserDefinedNames.add(tok.value);
          consumedRefTokenIndices.add(i);
          const restoreAt = tokens[i - 1].value === 'var' ? enclosingFunctionEnd : bindingScopeEnds[i];
          shadowModuleBinding(tok.value, restoreAt);
        }
      }
      if (varOpIdx >= 0) {
        const isDeclVar = isDeclVarLead;
        const op = tokens[varOpIdx].value;
        const chainVars = new Set<string>([tok.value]);
        consumedRefTokenIndices.add(i);
        let rhsStart = varOpIdx + 1;
        if (op === '=') {
          while (
            rhsStart + 1 < tokens.length &&
            !paramTokenIndices.has(rhsStart) &&
            tokens[rhsStart].type === 'ident' &&
            tokens[rhsStart + 1]?.type === 'punct' &&
            tokens[rhsStart + 1].value === '='
          ) {
            chainVars.add(tokens[rhsStart].value);
            consumedRefTokenIndices.add(rhsStart);
            rhsStart += 2;
          }
        }
        const rhsEnd = CodeModeInspector.findAssignmentEnd(tokens, rhsStart);
        const rhsTokens = tokens.slice(rhsStart, rhsEnd);

        const isObjLit =
          rhsTokens.length >= 2 &&
          rhsTokens[0].type === 'punct' &&
          rhsTokens[0].value === '{' &&
          closeIndexOf(rhsStart) === rhsEnd - 1;
        const isArrLit =
          !isObjLit &&
          rhsTokens.length >= 2 &&
          rhsTokens[0].type === 'punct' &&
          rhsTokens[0].value === '[' &&
          closeIndexOf(rhsStart) === rhsEnd - 1;

        // 追踪模块、createRequire、eval/Function/vm 别名与工具函数别名（含下标属性、浅拷贝与 .bind）
        if (op === '=') {
          const modKind = isArrLit
            ? null
            : isObjLit
              ? rhsTokens.some((t) => t.type === 'punct' && t.value === '...')
                ? CodeModeInspector.resolveModuleSource(rhsTokens, moduleAliases, requireFnAliases, seqLookup)
                : null
              : CodeModeInspector.resolveModuleSource(rhsTokens, moduleAliases, requireFnAliases, seqLookup);
          const fnAlias =
            isObjLit || isArrLit
              ? null
              : CodeModeInspector.resolveFunctionMemberRef(
                  rhsTokens,
                  moduleAliases,
                  fnAliases,
                  requireFnAliases,
                  localUserDefinedNames,
                  activeShadowedParams,
                  seqLookup,
                  deferDynamicMethod
                );
          const isCreatedRequire =
            isObjLit || isArrLit
              ? false
              : CodeModeInspector.isCreateRequireCall(
                  rhsTokens,
                  moduleAliases,
                  createRequireAliases,
                  seqLookup
                );
          const dynEvalRefKind =
            isObjLit || isArrLit
              ? null
              : CodeModeInspector.resolveDynamicEvalRefKind(
                  rhsTokens,
                  moduleAliases,
                  evalAliases,
                  functionCtorAliases,
                  vmExecFnAliases,
                  fnAliases,
                  requireFnAliases,
                  createRequireAliases,
                  localDeclaredFunctions,
                  localUserDefinedNames,
                  activeShadowedParams,
                  seqLookup
                );
          const isFnValueRhs =
            !isObjLit &&
            !isArrLit &&
            (rhsTokens[0]?.value === 'function' ||
              (rhsTokens[0]?.value === 'async' && rhsTokens[1]?.value === 'function') ||
              CodeModeInspector.findTopLevelPunct(rhsTokens, '=>') >= 0);
          if (modKind || fnAlias || dynEvalRefKind) {
            for (let idxMark = rhsStart; idxMark < rhsEnd; idxMark++) {
              consumedRefTokenIndices.add(idxMark);
            }
          }

          const declKeyword = isDeclVar ? tokens[i - 1].value : '';
          const declRestoreAt = declKeyword === 'var' ? enclosingFunctionEnd : bindingScopeEnds[i];
          for (const targetVar of chainVars) {
            // const/let 按块作用域恢复，var 按函数作用域恢复（普通代码块中的 var 离开花括号后继续有效）
            const isDeclaredTarget = isDeclVar && targetVar === tok.value;
            if (isDeclaredTarget) {
              shadowModuleBinding(targetVar, declRestoreAt, modKind ?? undefined);
            } else if (modKind) {
              moduleAliases.set(targetVar, modKind);
            } else if (!inFunction && braceDepth === 0) {
              moduleAliases.delete(targetVar);
            }
            if (isCreatedRequire) requireFnAliases.add(targetVar);
            if (fnAlias) fnAliases.set(targetVar, fnAlias);
            if (dynEvalRefKind === 'eval') evalAliases.add(targetVar);
            else if (dynEvalRefKind === 'function_ctor') functionCtorAliases.add(targetVar);
            else if (dynEvalRefKind === 'vm_exec') vmExecFnAliases.add(targetVar);
            if (isFnValueRhs) localDeclaredFunctions.add(targetVar);
            if (isDeclVar && !modKind && !fnAlias && !isCreatedRequire && !dynEvalRefKind) {
              localUserDefinedNames.add(targetVar);
            }
            if (isObjLit && !modKind) {
              objEnv.set(targetVar, {
                innerTokens: rhsTokens.slice(1, -1),
                tainted: braceDepth > 0 || inFunction || chainVars.size > 1,
              });
            } else {
              objEnv.delete(targetVar);
            }
            if (isArrLit) {
              arrEnv.set(targetVar, {
                innerTokens: rhsTokens.slice(1, -1),
                tainted: braceDepth > 0 || inFunction || chainVars.size > 1,
              });
            } else {
              arrEnv.delete(targetVar);
            }
          }
        }

        const baseEvaluated: EvaluatedExpr =
          isObjLit || isArrLit
            ? { values: [], hasUnknownPart: true }
            : CodeModeInspector.evaluateExprTokens(rhsTokens, seqLookup);
        const applyIdx = Math.max(rhsStart - 1, rhsEnd - 1);
        for (const targetVar of chainVars) {
          const evaluated =
            op === '+=' ? CodeModeInspector.concatEvaluated(seqLookup(targetVar), baseEvaluated) : baseEvaluated;
          pendingEnvUpdates.push({
            applyAfterIdx: applyIdx,
            varName: targetVar,
            evaluated,
            overwriteSeq: braceDepth === 0 && !inFunction,
          });
        }

        i = rhsStart - 1;
        flushDueEnvUpdates(i);
        continue;
      }

      // 检测 eval(...) / globalThis["eval"](...) / (() => {})["constructor"](...) / Function.bind(...)() / node:vm 动态脚本执行
      const dynEvalMatch = CodeModeInspector.matchDynamicCodeEvalAt(
        tokens,
        i,
        moduleAliases,
        requireFnAliases,
        createRequireAliases,
        fnAliases,
        evalAliases,
        functionCtorAliases,
        vmExecFnAliases,
        localDeclaredFunctions,
        localUserDefinedNames,
        activeShadowedParams,
        closeIndexOf,
        seqLookup
      );
      if (dynEvalMatch) {
        const markEnd = dynEvalMatch.consumedEndIdx ?? dynEvalMatch.openParenIdx;
        for (let idxMark = i; idxMark <= markEnd; idxMark++) {
          consumedRefTokenIndices.add(idxMark);
        }
        if (dynEvalMatch.forceUnresolved) {
          hasUnresolvedDynamicExec = true;
          hasUnresolvedDynamicFileAccess = true;
        }
        let evalGroups: JsToken[][];
        if (dynEvalMatch.overrideArgGroups) {
          evalGroups = dynEvalMatch.overrideArgGroups;
        } else {
          const closeEvalParen = closeIndexOf(dynEvalMatch.openParenIdx);
          evalGroups = CodeModeInspector.splitTopLevelTokens(
            tokens.slice(dynEvalMatch.openParenIdx + 1, closeEvalParen),
            ','
          ).filter((g) => g.length > 0);
          if (dynEvalMatch.callWrapper === 'call') {
            evalGroups = evalGroups.slice(1);
          } else if (dynEvalMatch.callWrapper === 'apply') {
            const applyArr = evalGroups[1] ?? [];
            if (
              applyArr.length >= 2 &&
              applyArr[0].value === '[' &&
              CodeModeInspector.findMatchingBracketOrBrace(applyArr, 0) === applyArr.length - 1
            ) {
              evalGroups = CodeModeInspector.splitTopLevelTokens(applyArr.slice(1, -1), ',').filter((g) => g.length > 0);
            } else {
              hasUnresolvedDynamicExec = true;
              hasUnresolvedDynamicFileAccess = true;
              evalGroups = [];
            }
          }
        }
        const targetCodeArg =
          dynEvalMatch.argPick === 'last' ? evalGroups[evalGroups.length - 1] : evalGroups[0];
        if (targetCodeArg && targetCodeArg.length > 0) {
          if (inFunction || activeLoopFrames.length > 0) {
            deferredDynamicEvals.push({
              argTokens: targetCodeArg,
              shadowedVars: new Set(activeShadowedParams),
            });
          } else {
            const evCode = CodeModeInspector.evaluateExprTokens(targetCodeArg, seqLookup);
            for (const codeStr of evCode.values) {
              scheduleNestedCode(codeStr, seqEnv);
            }
            if (evCode.hasUnknownPart || evCode.values.length === 0) {
              hasUnresolvedDynamicExec = true;
              hasUnresolvedDynamicFileAccess = true;
            }
          }
        }
      }

      // Reflect.apply / Reflect["apply"] 与 Reflect.construct / Reflect["construct"]（完整接入闭包与循环回边延迟求值）
      if (tok.type === 'ident' && tok.value === 'Reflect') {
        const reflectStep = CodeModeInspector.readMemberStep(tokens, i + 1, closeIndexOf, seqLookup);
        const reflectOpenP =
          reflectStep && tokens[reflectStep.nextIdx]?.value === '('
            ? reflectStep.nextIdx
            : reflectStep && tokens[reflectStep.nextIdx]?.value === '?.' && tokens[reflectStep.nextIdx + 1]?.value === '('
              ? reflectStep.nextIdx + 1
              : -1;
        if (
          reflectStep &&
          reflectOpenP >= 0 &&
          (reflectStep.names.includes('apply') || reflectStep.names.includes('construct'))
        ) {
          const reflectMethod = reflectStep.names.includes('construct') ? 'construct' : 'apply';
          const closeReflect = closeIndexOf(reflectOpenP);
          const reflectGroups = CodeModeInspector.splitTopLevelTokens(tokens.slice(reflectOpenP + 1, closeReflect), ',');
          const targetFnTokens = reflectGroups[0] ?? [];
          const dynRefKind = CodeModeInspector.resolveDynamicEvalRefKind(
            targetFnTokens,
            moduleAliases,
            evalAliases,
            functionCtorAliases,
            vmExecFnAliases,
            fnAliases,
            requireFnAliases,
            createRequireAliases,
            localDeclaredFunctions,
            localUserDefinedNames,
            activeShadowedParams,
            seqLookup
          );
          if (dynRefKind) {
            for (let idxMark = i; idxMark < closeReflect; idxMark++) {
              consumedRefTokenIndices.add(idxMark);
            }
            const arrArg = reflectMethod === 'construct' ? reflectGroups[1] ?? [] : reflectGroups[2] ?? [];
            if (
              arrArg.length >= 2 &&
              arrArg[0].value === '[' &&
              CodeModeInspector.findMatchingBracketOrBrace(arrArg, 0) === arrArg.length - 1
            ) {
              const innerItems = CodeModeInspector.splitTopLevelTokens(arrArg.slice(1, -1), ',').filter((g) => g.length > 0);
              const codeItem = dynRefKind === 'function_ctor' ? innerItems[innerItems.length - 1] : innerItems[0];
              if (codeItem && codeItem.length > 0) {
                if (inFunction || activeLoopFrames.length > 0) {
                  deferredDynamicEvals.push({
                    argTokens: codeItem,
                    shadowedVars: new Set(activeShadowedParams),
                  });
                } else {
                  const evCode = CodeModeInspector.evaluateExprTokens(codeItem, seqLookup);
                  for (const codeStr of evCode.values) scheduleNestedCode(codeStr, seqEnv);
                  if (evCode.hasUnknownPart || evCode.values.length === 0) {
                    hasUnresolvedDynamicExec = true;
                    hasUnresolvedDynamicFileAccess = true;
                  }
                }
              }
            } else {
              hasUnresolvedDynamicExec = true;
              hasUnresolvedDynamicFileAccess = true;
            }
          } else if (reflectMethod === 'apply') {
            const resolvedRef = CodeModeInspector.resolveFunctionMemberRef(
              targetFnTokens,
              moduleAliases,
              fnAliases,
              requireFnAliases,
              localUserDefinedNames,
              activeShadowedParams,
              seqLookup,
              deferDynamicMethod
            );
            if (resolvedRef) {
              const synthArgs = [
                ...(reflectGroups[1] ?? [{ type: 'ident', value: 'null' }]),
                { type: 'punct', value: ',' } as JsToken,
                ...(reflectGroups[2] ?? []),
              ];
              for (let idxMark = i; idxMark < closeReflect; idxMark++) {
                consumedRefTokenIndices.add(idxMark);
              }
              if (resolvedRef.dynamicMember && deferDynamicMethod) {
                if (inFunction) {
                  deferredClosures.push({
                    kind: resolvedRef.kind,
                    methodName: resolvedRef.methodName,
                    argTokens: synthArgs,
                    isWriteStdin: resolvedRef.isWriteStdin,
                    forceUnresolved: false,
                    callWrapper: 'apply',
                    dynamicMember: resolvedRef.dynamicMember,
                    localShadowedVars: new Set(activeShadowedParams),
                  });
                } else {
                  activeLoopFrames[activeLoopFrames.length - 1].deferredCalls.push({
                    kind: resolvedRef.kind,
                    methodName: resolvedRef.methodName,
                    argTokens: synthArgs,
                    isWriteStdin: resolvedRef.isWriteStdin,
                    forceUnresolved: false,
                    callWrapper: 'apply',
                    dynamicMember: resolvedRef.dynamicMember,
                    preCallEnv: new Map(seqEnv),
                    shadowedVars: new Set(activeShadowedParams),
                  });
                }
              } else {
                const candidates = [resolvedRef, ...(resolvedRef.alternatives ?? [])];
                for (const candidateRef of candidates) {
                  if (candidateRef.forceUnresolved) {
                    markUnresolvedCall(candidateRef);
                  }
                  if (inFunction) {
                    deferredClosures.push({
                      kind: candidateRef.kind,
                      methodName: candidateRef.methodName,
                      argTokens: synthArgs,
                      isWriteStdin: candidateRef.isWriteStdin,
                      forceUnresolved: candidateRef.forceUnresolved,
                      callWrapper: 'apply',
                      localShadowedVars: new Set(activeShadowedParams),
                    });
                  } else if (activeLoopFrames.length > 0) {
                    activeLoopFrames[activeLoopFrames.length - 1].deferredCalls.push({
                      kind: candidateRef.kind,
                      methodName: candidateRef.methodName,
                      argTokens: synthArgs,
                      isWriteStdin: candidateRef.isWriteStdin,
                      forceUnresolved: candidateRef.forceUnresolved,
                      callWrapper: 'apply',
                      preCallEnv: new Map(seqEnv),
                      shadowedVars: new Set(activeShadowedParams),
                    });
                  } else {
                    processResolvedCall(
                      candidateRef.kind,
                      candidateRef.methodName,
                      synthArgs,
                      candidateRef.isWriteStdin,
                      seqLookup,
                      'apply'
                    );
                  }
                }
              }
            }
          }
        }
      }

      // 识别真实底层工具调用（含模块别名、下标属性、(0, fn)(...)、解构别名、inline require(...) 与 .call/.apply/.bind）
      const callInfo = CodeModeInspector.matchToolCallAt(
        tokens,
        i,
        moduleAliases,
        fnAliases,
        requireFnAliases,
        localUserDefinedNames,
        activeShadowedParams,
        closeIndexOf,
        seqLookup,
        deferDynamicMethod
      );
      if (callInfo) {
        const candidates =
          callInfo.dynamicMember && deferDynamicMethod ? [callInfo] : [callInfo, ...(callInfo.alternatives ?? [])];
        for (const callCandidate of candidates) {
          const markEnd = callCandidate.consumedEndIdx ?? callCandidate.openParenIdx;
          for (let idxMark = i; idxMark <= markEnd; idxMark++) {
            consumedRefTokenIndices.add(idxMark);
          }
          if (callCandidate.forceUnresolved && !callCandidate.dynamicMember) {
            markUnresolvedCall(callCandidate);
          }
          const closeParen = closeIndexOf(callCandidate.openParenIdx);
          const argTokens = callCandidate.overrideArgTokens ?? tokens.slice(callCandidate.openParenIdx + 1, closeParen);

          // 标记被已知工具调用直接只读消费的顶层单标识符参数，避免误将其当成引用逃逸而污染
          if (!callCandidate.overrideArgTokens && callCandidate.openParenIdx + 1 < closeParen) {
            const wrapper = callCandidate.callWrapper ?? 'direct';
            if (wrapper === 'direct' || wrapper === 'call' || wrapper === 'apply') {
              const argRanges: Array<[number, number]> = [];
              let pD = 0;
              let bD = 0;
              let cD = 0;
              let segStart = callCandidate.openParenIdx + 1;
              for (let k = callCandidate.openParenIdx + 1; k < closeParen; k++) {
                const tk = tokens[k];
                if (tk.type === 'punct') {
                  if (tk.value === '(') pD += 1;
                  else if (tk.value === ')') pD = Math.max(0, pD - 1);
                  else if (tk.value === '[') bD += 1;
                  else if (tk.value === ']') bD = Math.max(0, bD - 1);
                  else if (tk.value === '{') cD += 1;
                  else if (tk.value === '}') cD = Math.max(0, cD - 1);
                  else if (tk.value === ',' && pD === 0 && bD === 0 && cD === 0) {
                    argRanges.push([segStart, k]);
                    segStart = k + 1;
                  }
                }
              }
              argRanges.push([segStart, closeParen]);
              if (wrapper !== 'direct' && argRanges[0]?.[1] - argRanges[0]?.[0] === 1) {
                safeModuleRefTokens.add(tokens[argRanges[0][0]]);
              }
              const baseIdx = wrapper === 'direct' ? 0 : 1;
              const firstRange = argRanges[baseIdx];
              if (firstRange && firstRange[1] - firstRange[0] === 1 && tokens[firstRange[0]]?.type === 'ident') {
                safeReadObjArrTokenIndices.add(firstRange[0]);
              }
              if (
                callCandidate.kind === 'shell' &&
                CodeModeInspector.SPAWN_ARRAY_ARG_METHODS.has(callCandidate.methodName)
              ) {
                const secondRange = argRanges[baseIdx + 1];
                if (secondRange && secondRange[1] - secondRange[0] === 1 && tokens[secondRange[0]]?.type === 'ident') {
                  safeReadObjArrTokenIndices.add(secondRange[0]);
                }
              }
            }
          }

          if (inFunction) {
            deferredClosures.push({
              kind: callCandidate.kind,
              methodName: callCandidate.methodName,
              argTokens,
              isWriteStdin: callCandidate.isWriteStdin,
              forceUnresolved: callCandidate.forceUnresolved,
              callWrapper: callCandidate.callWrapper,
              dynamicMember: callCandidate.dynamicMember,
              localShadowedVars: new Set(activeShadowedParams),
            });
          } else if (activeLoopFrames.length > 0) {
            activeLoopFrames[activeLoopFrames.length - 1].deferredCalls.push({
              kind: callCandidate.kind,
              methodName: callCandidate.methodName,
              argTokens,
              isWriteStdin: callCandidate.isWriteStdin,
              forceUnresolved: callCandidate.forceUnresolved,
              callWrapper: callCandidate.callWrapper,
              dynamicMember: callCandidate.dynamicMember,
              preCallEnv: new Map(seqEnv),
              shadowedVars: new Set(activeShadowedParams),
            });
          } else {
            processResolvedCall(
              callCandidate.kind,
              callCandidate.methodName,
              argTokens,
              callCandidate.isWriteStdin,
              seqLookup,
              callCandidate.callWrapper ?? 'direct',
              true
            );
          }
        }
      } else if (!consumedRefTokenIndices.has(i)) {
        // 检测未直接调用的高阶函数传递与对象属性包裹逃逸（如 payloads.map(tools["exec_command"])、{ fn: eval }、{ exec_command }）
        const bareRef = CodeModeInspector.matchBareToolFunctionRefAt(
          tokens,
          i,
          moduleAliases,
          fnAliases,
          evalAliases,
          functionCtorAliases,
          vmExecFnAliases,
          localUserDefinedNames,
          activeShadowedParams,
          closeIndexOf,
          seqLookup,
          directlyInEnclosingBrace && enclosingBraceKind === 'object',
          deferDynamicMethod
        );
        if (bareRef) {
          if (bareRef.kind === 'deferred' && bareRef.dynamicMember) {
            if (inFunction) {
              deferredClosures.push({
                kind: 'file',
                methodName: '__deferred_noop__',
                argTokens: [],
                isWriteStdin: false,
                dynamicMember: bareRef.dynamicMember,
                isBareRef: true,
                localShadowedVars: new Set(activeShadowedParams),
              });
            } else if (activeLoopFrames.length > 0) {
              activeLoopFrames[activeLoopFrames.length - 1].deferredCalls.push({
                kind: 'file',
                methodName: '__deferred_noop__',
                argTokens: [],
                isWriteStdin: false,
                dynamicMember: bareRef.dynamicMember,
                isBareRef: true,
                preCallEnv: new Map(seqEnv),
                shadowedVars: new Set(activeShadowedParams),
              });
            }
          } else if (bareRef.kind === 'both') {
            hasUnresolvedDynamicExec = true;
            hasUnresolvedDynamicFileAccess = true;
          } else if (bareRef.kind === 'shell') {
            hasUnresolvedDynamicExec = true;
          } else {
            hasUnresolvedDynamicFileAccess = true;
          }
          for (let idxMark = i; idxMark < bareRef.endIdx; idxMark++) {
            consumedRefTokenIndices.add(idxMark);
          }
        }
      }

      if (
        tok.type === 'ident' && moduleAliases.has(tok.value) && moduleAliases.get(tok.value) !== 'dynamic_mod' &&
        !consumedRefTokenIndices.has(i) && !safeModuleRefTokens.has(tok) && !paramTokenIndices.has(i) &&
        !activeShadowedParams.has(tok.value) &&
        !['.', '?.'].includes(tokens[i - 1]?.value) &&
        !['.', '?.', '[', ':', '='].includes(tokens[i + 1]?.value) &&
        !CodeModeInspector.isNonEscapingGuardContext(tokens, i, i + 1)
      ) {
        // fs 也包含递归删除，模块整体逃逸同时影响命令和文件防护。
        hasUnresolvedDynamicExec = true;
        hasUnresolvedDynamicFileAccess = true;
      }

      // 对象/数组引用逃逸污染传播：一旦赋值给其他别名、装入容器、传给辅助函数或取属性（非已知工具调用直接只读入参），立即标记 tainted
      if (
        tok.type === 'ident' &&
        !safeReadObjArrTokenIndices.has(i) &&
        !paramTokenIndices.has(i) &&
        tokens[i - 1]?.value !== '.' &&
        tokens[i - 1]?.value !== '?.' &&
        !(
          directlyInEnclosingBrace &&
          enclosingBraceKind === 'object' &&
          tokens[i + 1]?.type === 'punct' &&
          tokens[i + 1].value === ':' &&
          !tokens[i + 1].isTernaryColon
        ) &&
        (objEnv.has(tok.value) || arrEnv.has(tok.value))
      ) {
        const storedObj = objEnv.get(tok.value);
        if (storedObj) storedObj.tainted = true;
        const storedArr = arrEnv.get(tok.value);
        if (storedArr) storedArr.tainted = true;
      }

      flushDueEnvUpdates(i);
    }

    flushDueEnvUpdates(tokens.length);
    while (activeLoopFrames.length > 0) {
      flushPoppedLoopFrame(activeLoopFrames.pop()!);
    }

    for (const dynEval of deferredDynamicEvals) {
      const dynLookup = (name: string): EvaluatedExpr => {
        if (dynEval.shadowedVars.has(name)) {
          return { values: [], hasUnknownPart: true };
        }
        return allTimeEnv.get(name) ?? { values: [], hasUnknownPart: true };
      };
      const evCode = CodeModeInspector.evaluateExprTokens(dynEval.argTokens, dynLookup);
      for (const codeStr of evCode.values) {
        scheduleNestedCode(codeStr, allTimeEnv);
      }
      if (evCode.hasUnknownPart || evCode.values.length === 0) {
        hasUnresolvedDynamicExec = true;
        hasUnresolvedDynamicFileAccess = true;
      }
    }

    // 处理函数/闭包内部的调用（自由变量按全生命周期集合校验，并重算动态方法候选）
    for (const closureCall of deferredClosures) {
      const closureLookup = (name: string): EvaluatedExpr => {
        if (closureCall.localShadowedVars.has(name)) {
          return { values: [], hasUnknownPart: true };
        }
        return allTimeEnv.get(name) ?? { values: [], hasUnknownPart: true };
      };
      processDeferredCall(closureCall, closureLookup, allTimeEnv);
    }

    return {
      commands,
      paths,
      hasUnresolvedDynamicExec,
      hasUnresolvedDynamicFileAccess,
    };
  }

  private static objectTokensMayEnableRecursive(
    optTokens: JsToken[],
    lookupVar: (name: string) => EvaluatedExpr
  ): boolean {
    const unwrapped = CodeModeInspector.unwrapExprWrappers(optTokens);
    if (unwrapped.length === 0) return false;
    if (
      unwrapped.length === 1 &&
      unwrapped[0].type === 'ident' &&
      (unwrapped[0].value === 'undefined' || unwrapped[0].value === 'null')
    ) {
      return false;
    }
    if (
      unwrapped[0].type === 'punct' &&
      unwrapped[0].value === '{' &&
      CodeModeInspector.findMatchingBracketOrBrace(unwrapped, 0) === unwrapped.length - 1
    ) {
      const props = CodeModeInspector.splitTopLevelTokens(unwrapped.slice(1, -1), ',');
      let mayBeRecursive = false;
      for (const p of props) {
        if (p.length === 0) continue;
        // 按 JS 属性求值顺序从左到右追踪最终生效状态：后续出现展开 `...options` 或计算属性 `[k]` 时可能覆盖先前的 `recursive: false`
        if (p[0].value === '...' || p[0].value === '[') {
          mayBeRecursive = true;
          continue;
        }
        const colon = CodeModeInspector.findTopLevelPunct(p, ':');
        if (colon === -1) {
          if (p.length === 1 && p[0].type === 'ident' && p[0].value === 'recursive') {
            const ev = lookupVar('recursive');
            const definitelyFalse =
              !ev.hasUnknownPart && ev.values.length === 1 && ev.values[0] === 'false';
            mayBeRecursive = !definitelyFalse;
          } else if (p.length > 1) {
            const accIdx = p[0]?.type === 'ident' && (p[0].value === 'get' || p[0].value === 'async') ? 1 : 0;
            const kTok = p[accIdx];
            if (!kTok || kTok.value === '[' || kTok.value === 'recursive') {
              mayBeRecursive = true;
            }
          }
        } else {
          const kName = p[0].type === 'ident' || p[0].type === 'string' ? p[0].value : '';
          if (kName === 'recursive') {
            const vToks = CodeModeInspector.unwrapExprWrappers(p.slice(colon + 1));
            if (vToks.length === 1 && vToks[0].type === 'ident' && vToks[0].value === 'false') {
              mayBeRecursive = false;
            } else {
              const ev = CodeModeInspector.evaluateExprTokens(vToks, lookupVar);
              const definitelyFalse =
                !ev.hasUnknownPart && ev.values.length === 1 && ev.values[0] === 'false';
              mayBeRecursive = !definitelyFalse;
            }
          }
        }
      }
      return mayBeRecursive;
    }
    return true;
  }

  private static classifyModuleSpec(rawSpec: string): ModuleKind | null {
    const spec = rawSpec.replace(/^node:/, '');
    if (spec === 'child_process') return 'child_process';
    if (spec === 'fs' || spec === 'fs/promises') return 'fs';
    if (spec === 'vm') return 'vm';
    if (spec === 'module') return 'module';
    return null;
  }

  /**
   * 单遍线性时间 O(K) 剥离最外层配对圆括号 (((expr))) -> expr，彻底消除循环查找导致的 O(N^2)/O(N^3) 卡死
   */
  private static unwrapOuterParens(tokens: JsToken[]): JsToken[] {
    if (
      tokens.length < 2 ||
      tokens[0].type !== 'punct' ||
      tokens[0].value !== '(' ||
      tokens[tokens.length - 1].type !== 'punct' ||
      tokens[tokens.length - 1].value !== ')'
    ) {
      return tokens;
    }
    let maxLead = 0;
    while (
      maxLead * 2 < tokens.length &&
      tokens[maxLead].type === 'punct' &&
      tokens[maxLead].value === '(' &&
      tokens[tokens.length - 1 - maxLead].type === 'punct' &&
      tokens[tokens.length - 1 - maxLead].value === ')'
    ) {
      maxLead += 1;
    }
    if (maxLead === 0) return tokens;

    const closeAt = new Int32Array(maxLead).fill(-1);
    const stack: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t.type !== 'punct') continue;
      if (t.value === '(') {
        stack.push(i);
      } else if (t.value === ')' && stack.length > 0) {
        const openIdx = stack.pop()!;
        if (openIdx < maxLead) {
          closeAt[openIdx] = i;
        }
      }
    }
    let strip = 0;
    while (strip < maxLead && closeAt[strip] === tokens.length - 1 - strip) {
      strip += 1;
    }
    return strip > 0 ? tokens.slice(strip, tokens.length - strip) : tokens;
  }

  private static skipPostfixNonNullBangs(tokens: JsToken[], startIdx: number): number {
    let pos = startIdx;
    while (tokens[pos]?.type === 'punct' && tokens[pos].value === '!' && !tokens[pos].hasNewlineBefore) {
      pos += 1;
    }
    return pos;
  }

  private static findInlineExprTypeEnd(toks: JsToken[], typeStartIdx: number): number {
    let angleDepth = 0;
    for (let k = typeStartIdx; k < toks.length; k++) {
      const t = toks[k];
      let endAtom = k;
      if (t.type === 'punct') {
        if (t.value === '(' || t.value === '[' || t.value === '{') {
          endAtom = Math.min(
            toks.length - 1,
            t.value === '('
              ? CodeModeInspector.findMatchingParen(toks, k)
              : CodeModeInspector.findMatchingBracketOrBrace(toks, k)
          );
        } else if (t.value === '<') {
          angleDepth += 1;
          continue;
        } else if (t.value === '>' && angleDepth > 0) {
          angleDepth -= 1;
          endAtom = k;
        } else if (
          angleDepth === 0 &&
          (t.value === '+' ||
            t.value === '-' ||
            t.value === '*' ||
            t.value === '/' ||
            t.value === '%' ||
            t.value === '&&' ||
            t.value === '||' ||
            t.value === '??' ||
            t.value === '?' ||
            t.value === ':' ||
            t.value === ',' ||
            t.value === ';' ||
            t.value === '=' ||
            t.value === '+=' ||
            t.value === '===' ||
            t.value === '!==' ||
            t.value === '==' ||
            t.value === '!=' ||
            t.value === '<=' ||
            t.value === '>=')
        ) {
          return k - 1;
        }
      }
      k = endAtom;
      if (angleDepth > 0) continue;

      const cur = toks[k];
      const next = toks[k + 1];
      if (!next) return k;
      if (
        next.type === 'punct' &&
        (next.value === '+' ||
          next.value === '-' ||
          next.value === '*' ||
          next.value === '/' ||
          next.value === '%' ||
          next.value === '&&' ||
          next.value === '||' ||
          next.value === '??' ||
          next.value === '?' ||
          next.value === ':' ||
          next.value === ',' ||
          next.value === ';' ||
          next.value === '=' ||
          next.value === '+=' ||
          next.value === '===' ||
          next.value === '!==' ||
          next.value === '==' ||
          next.value === '!=' ||
          next.value === '<=' ||
          next.value === '>=' ||
          next.value === ')' ||
          next.value === ']' ||
          next.value === '}')
      ) {
        return k;
      }
      if (next.type === 'ident' && (next.value === 'as' || next.value === 'satisfies') && !next.hasNewlineBefore) {
        return k;
      }
      if (next.hasNewlineBefore) {
        const curContinues =
          (cur.type === 'punct' && (cur.value === '|' || cur.value === '&' || cur.value === '=>')) ||
          (cur.type === 'ident' &&
            (cur.value === 'extends' ||
              cur.value === 'keyof' ||
              cur.value === 'typeof' ||
              cur.value === 'readonly' ||
              cur.value === 'infer'));
        const nextContinues =
          next.type === 'punct' && (next.value === '|' || next.value === '&' || next.value === '=>');
        if (!curContinues && !nextContinues) {
          return k;
        }
      }
    }
    return toks.length - 1;
  }

  /**
   * 剥离 TypeScript 编译期表达式包装（圆括号、顶层 `as Type` / `satisfies Type`、前缀 `<Type>expr`、后缀非空断言 `expr!`）
   */
  private static unwrapExprWrappers(rawTokens: JsToken[]): JsToken[] {
    let toks = rawTokens;
    for (let iter = 0; iter < 8; iter++) {
      let changed = false;
      const unp = CodeModeInspector.unwrapOuterParens(toks);
      if (unp.length !== toks.length) {
        toks = unp;
        changed = true;
      }
      while (
        toks.length >= 2 &&
        toks[toks.length - 1].type === 'punct' &&
        toks[toks.length - 1].value === '!' &&
        !toks[toks.length - 1].hasNewlineBefore
      ) {
        toks = toks.slice(0, -1);
        changed = true;
      }
      // 前缀尖括号类型断言 `<any>expr`
      if (toks.length >= 4 && toks[0].type === 'punct' && toks[0].value === '<') {
        let angleDepth = 0;
        let closeAngle = -1;
        for (let k = 0; k < toks.length; k++) {
          const t = toks[k];
          if (t.type === 'punct') {
            if (t.value === '(' || t.value === '[' || t.value === '{') {
              k = Math.min(
                toks.length - 1,
                t.value === '('
                  ? CodeModeInspector.findMatchingParen(toks, k)
                  : CodeModeInspector.findMatchingBracketOrBrace(toks, k)
              );
              continue;
            }
            if (t.value === '<') {
              angleDepth += 1;
              continue;
            }
            if (t.value === '>' && angleDepth > 0) {
              angleDepth -= 1;
              if (angleDepth === 0) {
                closeAngle = k;
                break;
              }
              continue;
            }
            if (t.value === ';' || t.value === '&&' || t.value === '||' || t.value === '+' || t.value === '-') {
              break;
            }
          }
        }
        if (closeAngle > 0 && closeAngle + 1 < toks.length) {
          toks = toks.slice(closeAngle + 1);
          changed = true;
          continue;
        }
      }
      // 顶层中缀 `as Type` / `satisfies Type`（保留后续 `+ "..."` 等二元表达式部分）
      let pDepth = 0;
      let bDepth = 0;
      let cDepth = 0;
      let hasTopLevelAssertion = false;
      for (let k = 0; k < toks.length; k++) {
        const t = toks[k];
        if (t.type === 'punct') {
          if (t.value === '(') pDepth += 1;
          else if (t.value === ')') pDepth = Math.max(0, pDepth - 1);
          else if (t.value === '[') bDepth += 1;
          else if (t.value === ']') bDepth = Math.max(0, bDepth - 1);
          else if (t.value === '{') cDepth += 1;
          else if (t.value === '}') cDepth = Math.max(0, cDepth - 1);
        } else if (
          k > 0 &&
          pDepth === 0 &&
          bDepth === 0 &&
          cDepth === 0 &&
          t.type === 'ident' &&
          (t.value === 'as' || t.value === 'satisfies') &&
          !t.hasNewlineBefore &&
          toks[k - 1]?.value !== '.' &&
          toks[k - 1]?.value !== '?.' &&
          k + 1 < toks.length
        ) {
          hasTopLevelAssertion = true;
          break;
        }
      }
      if (hasTopLevelAssertion) {
        const stripped: JsToken[] = [];
        pDepth = 0;
        bDepth = 0;
        cDepth = 0;
        for (let k = 0; k < toks.length; k++) {
          const t = toks[k];
          if (t.type === 'punct') {
            if (t.value === '(') pDepth += 1;
            else if (t.value === ')') pDepth = Math.max(0, pDepth - 1);
            else if (t.value === '[') bDepth += 1;
            else if (t.value === ']') bDepth = Math.max(0, bDepth - 1);
            else if (t.value === '{') cDepth += 1;
            else if (t.value === '}') cDepth = Math.max(0, cDepth - 1);
          } else if (
            stripped.length > 0 &&
            pDepth === 0 &&
            bDepth === 0 &&
            cDepth === 0 &&
            t.type === 'ident' &&
            (t.value === 'as' || t.value === 'satisfies') &&
            !t.hasNewlineBefore &&
            toks[k - 1]?.value !== '.' &&
            toks[k - 1]?.value !== '?.' &&
            k + 1 < toks.length
          ) {
            const typeEnd = CodeModeInspector.findInlineExprTypeEnd(toks, k + 1);
            if (typeEnd >= k + 1) {
              k = typeEnd;
              changed = true;
              continue;
            }
          }
          stripped.push(t);
        }
        toks = stripped;
      }
      if (!changed) break;
    }
    return toks;
  }

  private static resolveRequireOrImportArg(
    argTokens: JsToken[],
    lookupVar?: (name: string) => EvaluatedExpr
  ): ModuleKind | null {
    if (argTokens.length === 0) return null;
    if (argTokens.length === 1 && argTokens[0].type === 'string') {
      return CodeModeInspector.classifyModuleSpec(argTokens[0].value);
    }
    const effectiveLookup = lookupVar ?? (() => ({ values: [], hasUnknownPart: true }));
    const ev = CodeModeInspector.evaluateExprTokens(argTokens, effectiveLookup);
    for (const v of ev.values) {
      const classified = CodeModeInspector.classifyModuleSpec(v);
      if (classified) return classified;
    }
    if (ev.hasUnknownPart || ev.values.length === 0) {
      return 'dynamic_mod';
    }
    return null;
  }

  /**
   * 统一前向读取一步成员属性访问：兼容后缀非空断言 `obj!.prop`、`.prop`、`?.prop`、`[expr]` 与 `?.[expr]`
   */
  private static readMemberStep(
    tokens: JsToken[],
    afterObjIdx: number,
    closeIndexOf?: (openIdx: number) => number,
    lookupVar?: (name: string) => EvaluatedExpr
  ): { names: string[]; hasUnknownKey: boolean; nextIdx: number; dynamicKeyTokens?: JsToken[] } | null {
    const pos = CodeModeInspector.skipPostfixNonNullBangs(tokens, afterObjIdx);
    const tok = tokens[pos];
    if (!tok || tok.type !== 'punct') return null;

    if ((tok.value === '.' || tok.value === '?.') && tokens[pos + 1]?.type === 'ident') {
      return {
        names: [tokens[pos + 1].value],
        hasUnknownKey: false,
        nextIdx: CodeModeInspector.skipPostfixNonNullBangs(tokens, pos + 2),
      };
    }

    let openBracketIdx = -1;
    if (tok.value === '[') {
      openBracketIdx = pos;
    } else if (tok.value === '?.' && tokens[pos + 1]?.type === 'punct' && tokens[pos + 1].value === '[') {
      openBracketIdx = pos + 1;
    }
    if (openBracketIdx >= 0) {
      const closeBracketIdx = closeIndexOf
        ? closeIndexOf(openBracketIdx)
        : CodeModeInspector.findMatchingBracketOrBrace(tokens, openBracketIdx);
      if (closeBracketIdx <= openBracketIdx || closeBracketIdx >= tokens.length) {
        return null;
      }
      const keyTokens = tokens.slice(openBracketIdx + 1, closeBracketIdx);
      if (keyTokens.length === 0) return null;
      const effectiveLookup = lookupVar ?? (() => ({ values: [], hasUnknownPart: true }));
      const ev = CodeModeInspector.evaluateExprTokens(keyTokens, effectiveLookup);
      const isStaticStringKey = keyTokens.length === 1 && keyTokens[0].type === 'string';
      return {
        names: ev.values,
        hasUnknownKey: ev.hasUnknownPart || ev.values.length === 0,
        nextIdx: CodeModeInspector.skipPostfixNonNullBangs(tokens, closeBracketIdx + 1),
        dynamicKeyTokens: isStaticStringKey ? undefined : keyTokens,
      };
    }

    return null;
  }

  /**
   * 统一反向剥离表达式末尾一步成员访问：兼容 TS 断言包装、`.prop`、`?.prop`、`[expr]` 与 `?.[expr]`
   */
  private static splitTrailingMemberStep(
    rawToks: JsToken[],
    lookupVar?: (name: string) => EvaluatedExpr
  ): { receiverTokens: JsToken[]; names: string[]; hasUnknownKey: boolean; dynamicKeyTokens?: JsToken[] } | null {
    const toks = CodeModeInspector.unwrapExprWrappers(rawToks);
    if (toks.length < 3) return null;
    const last = toks[toks.length - 1];
    const prev = toks[toks.length - 2];
    if (last.type === 'ident' && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) {
      return {
        receiverTokens: CodeModeInspector.unwrapExprWrappers(toks.slice(0, -2)),
        names: [last.value],
        hasUnknownKey: false,
      };
    }
    if (last.type === 'punct' && last.value === ']') {
      let depth = 0;
      let openB = -1;
      for (let i = toks.length - 1; i >= 0; i--) {
        if (toks[i].type === 'punct' && toks[i].value === ']') depth += 1;
        else if (toks[i].type === 'punct' && toks[i].value === '[') {
          depth -= 1;
          if (depth === 0) {
            openB = i;
            break;
          }
        }
      }
      if (openB > 0) {
        const recvEnd = toks[openB - 1]?.type === 'punct' && toks[openB - 1].value === '?.' ? openB - 1 : openB;
        if (recvEnd > 0) {
          const keyTokens = toks.slice(openB + 1, toks.length - 1);
          if (keyTokens.length === 0) return null;
          const effectiveLookup = lookupVar ?? (() => ({ values: [], hasUnknownPart: true }));
          const ev = CodeModeInspector.evaluateExprTokens(keyTokens, effectiveLookup);
          const isStaticStringKey = keyTokens.length === 1 && keyTokens[0].type === 'string';
          return {
            receiverTokens: CodeModeInspector.unwrapExprWrappers(toks.slice(0, recvEnd)),
            names: ev.values,
            hasUnknownKey: ev.hasUnknownPart || ev.values.length === 0,
            dynamicKeyTokens: isStaticStringKey ? undefined : keyTokens,
          };
        }
      }
    }
    return null;
  }

  private static peelTrailingBindCalls(
    rawToks: JsToken[],
    lookupVar?: (name: string) => EvaluatedExpr
  ): { coreTokens: JsToken[]; boundArgGroups: JsToken[][]; hadBind: boolean } {
    let toks = CodeModeInspector.unwrapExprWrappers(rawToks);
    const boundArgGroups: JsToken[][] = [];
    let hadBind = false;
    while (toks.length >= 4 && toks[toks.length - 1]?.type === 'punct' && toks[toks.length - 1].value === ')') {
      const openP = CodeModeInspector.findBackwardMatchingParen(toks, toks.length - 1);
      if (openP <= 0) break;
      const beforeCallEnd = toks[openP - 1]?.type === 'punct' && toks[openP - 1].value === '?.' ? openP - 1 : openP;
      const calleeSlice = CodeModeInspector.unwrapExprWrappers(toks.slice(0, beforeCallEnd));
      const mStep = CodeModeInspector.splitTrailingMemberStep(calleeSlice, lookupVar);
      if (!mStep || !mStep.names.includes('bind')) break;
      const bindArgs = CodeModeInspector.splitTopLevelTokens(toks.slice(openP + 1, toks.length - 1), ',')
        .slice(1)
        .filter((g) => g.length > 0);
      if (bindArgs.length > 0) {
        boundArgGroups.unshift(...bindArgs);
      }
      hadBind = true;
      toks = CodeModeInspector.unwrapExprWrappers(mStep.receiverTokens);
    }
    return { coreTokens: toks, boundArgGroups, hadBind };
  }

  private static joinArgGroups(groups: JsToken[][]): JsToken[] {
    const out: JsToken[] = [];
    for (let i = 0; i < groups.length; i++) {
      if (i > 0) out.push({ type: 'punct', value: ',' });
      out.push(...groups[i]);
    }
    return out;
  }

  /**
   * 统一匹配调用尾部：后缀 `!`、标签模板 `` fn`...` ``、`(...)`、`?.(...)`、`.call(...)`、`.apply(...)` 及 `.bind(...)` 链
   */
  private static matchCallOrBindTail(
    tokens: JsToken[],
    afterCalleeIdx: number,
    closeIndexOf?: (openIdx: number) => number,
    lookupVar?: (name: string) => EvaluatedExpr
  ): {
    openParenIdx: number;
    consumedEndIdx: number;
    callWrapper: 'direct' | 'call' | 'apply';
    overrideArgGroups?: JsToken[][];
    forceUnresolved?: boolean;
  } | null {
    const closeOf = (openIdx: number) =>
      closeIndexOf ? closeIndexOf(openIdx) : CodeModeInspector.findMatchingParen(tokens, openIdx);

    const pos = CodeModeInspector.skipPostfixNonNullBangs(tokens, afterCalleeIdx);

    if (tokens[pos]?.type === 'template') {
      const tplTok = tokens[pos];
      const hasInterpolations = Boolean(tplTok.segments?.some((s) => s.kind === 'expr'));
      return {
        openParenIdx: pos,
        consumedEndIdx: pos,
        callWrapper: 'direct',
        overrideArgGroups: [[tplTok]],
        forceUnresolved: hasInterpolations,
      };
    }

    if (tokens[pos]?.type === 'punct' && tokens[pos].value === '(') {
      return { openParenIdx: pos, consumedEndIdx: pos, callWrapper: 'direct' };
    }
    if (tokens[pos]?.value === '?.' && tokens[pos + 1]?.value === '(') {
      return { openParenIdx: pos + 1, consumedEndIdx: pos + 1, callWrapper: 'direct' };
    }

    const mStep = CodeModeInspector.readMemberStep(tokens, pos, closeIndexOf, lookupVar);
    if (!mStep) return null;

    const firstOpenP =
      tokens[mStep.nextIdx]?.value === '('
        ? mStep.nextIdx
        : tokens[mStep.nextIdx]?.value === '?.' && tokens[mStep.nextIdx + 1]?.value === '('
          ? mStep.nextIdx + 1
          : -1;
    if (firstOpenP < 0) return null;

    if (mStep.names.includes('call') || mStep.names.includes('apply')) {
      return {
        openParenIdx: firstOpenP,
        consumedEndIdx: firstOpenP,
        callWrapper: mStep.names.includes('apply') ? 'apply' : 'call',
      };
    }

    if (mStep.names.includes('bind')) {
      const accumulatedGroups: JsToken[][] = [];
      let cursor = pos;
      let lastBindOpen = firstOpenP;
      while (cursor < tokens.length) {
        const bStep = CodeModeInspector.readMemberStep(tokens, cursor, closeIndexOf, lookupVar);
        if (!bStep || !bStep.names.includes('bind')) break;
        const bOpen =
          tokens[bStep.nextIdx]?.value === '('
            ? bStep.nextIdx
            : tokens[bStep.nextIdx]?.value === '?.' && tokens[bStep.nextIdx + 1]?.value === '('
              ? bStep.nextIdx + 1
              : -1;
        if (bOpen < 0) break;
        const bClose = closeOf(bOpen);
        if (bClose <= bOpen || bClose >= tokens.length) break;
        const bGroups = CodeModeInspector.splitTopLevelTokens(tokens.slice(bOpen + 1, bClose), ',')
          .slice(1)
          .filter((g) => g.length > 0);
        accumulatedGroups.push(...bGroups);
        lastBindOpen = bOpen;
        cursor = CodeModeInspector.skipPostfixNonNullBangs(tokens, bClose + 1);
      }

      if (tokens[cursor]?.type === 'template') {
        const tplTok = tokens[cursor];
        const hasInterpolations = Boolean(tplTok.segments?.some((s) => s.kind === 'expr'));
        accumulatedGroups.push([tplTok]);
        return {
          openParenIdx: cursor,
          consumedEndIdx: cursor,
          callWrapper: 'direct',
          overrideArgGroups: accumulatedGroups,
          forceUnresolved: hasInterpolations,
        };
      }

      // 检查 .bind(...) 之后是否紧跟 () / ?.() / .call() / .apply() 立即调用
      const directOpen =
        tokens[cursor]?.value === '('
          ? cursor
          : tokens[cursor]?.value === '?.' && tokens[cursor + 1]?.value === '('
            ? cursor + 1
            : -1;
      if (directOpen >= 0) {
        const directClose = closeOf(directOpen);
        const callGroups = CodeModeInspector.splitTopLevelTokens(tokens.slice(directOpen + 1, directClose), ',').filter(
          (g) => g.length > 0
        );
        accumulatedGroups.push(...callGroups);
        return {
          openParenIdx: directOpen,
          consumedEndIdx: directOpen,
          callWrapper: 'direct',
          overrideArgGroups: accumulatedGroups,
        };
      }

      const postStep = CodeModeInspector.readMemberStep(tokens, cursor, closeIndexOf, lookupVar);
      const postOpen =
        postStep && tokens[postStep.nextIdx]?.value === '('
          ? postStep.nextIdx
          : postStep && tokens[postStep.nextIdx]?.value === '?.' && tokens[postStep.nextIdx + 1]?.value === '('
            ? postStep.nextIdx + 1
            : -1;
      if (postStep && postOpen >= 0 && (postStep.names.includes('call') || postStep.names.includes('apply'))) {
        const postClose = closeOf(postOpen);
        const postGroups = CodeModeInspector.splitTopLevelTokens(tokens.slice(postOpen + 1, postClose), ',');
        if (postStep.names.includes('call')) {
          accumulatedGroups.push(...postGroups.slice(1).filter((g) => g.length > 0));
          return {
            openParenIdx: postOpen,
            consumedEndIdx: postOpen,
            callWrapper: 'direct',
            overrideArgGroups: accumulatedGroups,
          };
        }
        const applyArr = postGroups[1] ?? [];
        if (
          applyArr.length >= 2 &&
          applyArr[0].value === '[' &&
          CodeModeInspector.findMatchingBracketOrBrace(applyArr, 0) === applyArr.length - 1
        ) {
          accumulatedGroups.push(
            ...CodeModeInspector.splitTopLevelTokens(applyArr.slice(1, -1), ',').filter((g) => g.length > 0)
          );
          return {
            openParenIdx: postOpen,
            consumedEndIdx: postOpen,
            callWrapper: 'direct',
            overrideArgGroups: accumulatedGroups,
          };
        }
        return {
          openParenIdx: postOpen,
          consumedEndIdx: postOpen,
          callWrapper: 'direct',
          overrideArgGroups: accumulatedGroups,
          forceUnresolved: true,
        };
      }

      if (accumulatedGroups.length > 0) {
        return {
          openParenIdx: lastBindOpen,
          consumedEndIdx: cursor - 1,
          callWrapper: 'direct',
          overrideArgGroups: accumulatedGroups,
        };
      }
    }

    return null;
  }

  private static findTopLevelDeclBodyBrace(
    tokens: JsToken[],
    startIdx: number,
    closeIndexOf: (openIdx: number) => number
  ): number {
    let angleDepth = 0;
    for (let k = startIdx; k < tokens.length; k++) {
      const t = tokens[k];
      if (t.type === 'punct') {
        if (angleDepth === 0 && t.value === ';') return -1;
        if (t.value === '<') {
          angleDepth += 1;
          continue;
        }
        if (t.value === '>' && angleDepth > 0) {
          angleDepth -= 1;
          continue;
        }
        if (t.value === '(' || t.value === '[') {
          k = Math.min(tokens.length - 1, closeIndexOf(k));
          continue;
        }
        if (t.value === '{') {
          if (angleDepth === 0) return k;
          k = Math.min(tokens.length - 1, closeIndexOf(k));
          continue;
        }
      }
    }
    return -1;
  }

  /**
   * 跳过声明处的泛型形参列表 `<T, U extends Foo = Bar>`（严格校验形参起始标识符、禁止运行时运算符并限制窗口，消除 O(N^2) 风险）
   */
  private static skipOptionalTypeParams(
    tokens: JsToken[],
    startIdx: number,
    closeIndexOf?: (openIdx: number) => number
  ): number {
    if (
      tokens[startIdx]?.type !== 'punct' ||
      tokens[startIdx].value !== '<' ||
      tokens[startIdx + 1]?.type !== 'ident'
    ) {
      return startIdx;
    }
    const maxEnd = Math.min(tokens.length, startIdx + 128);
    let depth = 0;
    for (let k = startIdx; k < maxEnd; k++) {
      const t = tokens[k];
      if (t.type === 'punct') {
        if (t.value === '(' || t.value === '[' || t.value === '{') {
          if (!closeIndexOf) return startIdx;
          const closed = closeIndexOf(k);
          if (closed >= maxEnd) return startIdx;
          k = closed;
          continue;
        }
        if (t.value === '<') {
          depth += 1;
          continue;
        }
        if (t.value === '>') {
          depth -= 1;
          if (depth === 0) return k + 1;
          continue;
        }
        if (
          t.value === ';' ||
          t.value === '&&' ||
          t.value === '||' ||
          t.value === '??' ||
          t.value === '+' ||
          t.value === '-' ||
          t.value === '*' ||
          t.value === '/' ||
          t.value === '!' ||
          t.value === '+=' ||
          t.value === '===' ||
          t.value === '!==' ||
          t.value === '==' ||
          t.value === '!=' ||
          t.value === '<=' ||
          t.value === '++' ||
          t.value === '--'
        ) {
          return startIdx;
        }
      }
    }
    return startIdx;
  }

  private static skipTypeAnnotationBeforeAssign(
    tokens: JsToken[],
    colonIdx: number,
    closeIndexOf: (openIdx: number) => number
  ): number {
    if (tokens[colonIdx]?.isTernaryColon) return -1;
    let angleDepth = 0;
    for (let k = colonIdx + 1; k < tokens.length; k++) {
      const t = tokens[k];
      let endOfAtom = k;
      if (t.type === 'punct') {
        if (angleDepth === 0 && (t.value === '=' || t.value === ';' || t.value === ',')) {
          return k;
        }
        if (
          angleDepth === 0 &&
          (t.value === '&&' ||
            t.value === '||' ||
            t.value === '??' ||
            t.value === '+' ||
            t.value === '-' ||
            t.value === '!' ||
            t.value === '+=' ||
            t.value === '===' ||
            t.value === '!==' ||
            t.value === '==' ||
            t.value === '!=')
        ) {
          return -1;
        }
        if (t.value === '(' || t.value === '[' || t.value === '{') {
          endOfAtom = Math.min(tokens.length - 1, closeIndexOf(k));
        } else if (t.value === '<') {
          angleDepth += 1;
          continue;
        } else if (t.value === '>' && angleDepth > 0) {
          angleDepth -= 1;
          endOfAtom = k;
        }
      }
      k = endOfAtom;
      if (angleDepth > 0) continue;

      const cur = tokens[k];
      const next = tokens[k + 1];
      if (!next) return k + 1;
      if (next.type === 'punct' && (next.value === '=' || next.value === ';' || next.value === ',')) {
        return k + 1;
      }
      if (next.hasNewlineBefore) {
        const curIsPrefixOrInfix =
          (cur.type === 'punct' &&
            (cur.value === '|' || cur.value === '&' || cur.value === '?' || cur.value === ':' || cur.value === '=>')) ||
          (cur.type === 'ident' &&
            (cur.value === 'extends' ||
              cur.value === 'keyof' ||
              cur.value === 'typeof' ||
              cur.value === 'readonly' ||
              cur.value === 'infer'));
        const nextIsContinuation =
          (next.type === 'punct' &&
            (next.value === '|' ||
              next.value === '&' ||
              next.value === '?' ||
              next.value === ':' ||
              next.value === '=>')) ||
          (next.type === 'ident' && next.value === 'extends');
        if (!curIsPrefixOrInfix && !nextIsContinuation) {
          return k + 1;
        }
      }
    }
    return tokens.length;
  }

  private static findTypeAliasEnd(
    tokens: JsToken[],
    startIdx: number,
    closeIndexOf: (openIdx: number) => number
  ): number {
    let angleDepth = 0;
    for (let k = startIdx; k < tokens.length; k++) {
      const t = tokens[k];
      let endOfAtom = k;
      if (t.type === 'punct') {
        if (t.value === ';') return k;
        if (t.value === '(' || t.value === '[' || t.value === '{') {
          endOfAtom = Math.min(tokens.length - 1, closeIndexOf(k));
        } else if (t.value === '<') {
          angleDepth += 1;
          continue;
        } else if (t.value === '>' && angleDepth > 0) {
          angleDepth -= 1;
          endOfAtom = k;
        }
      }
      k = endOfAtom;
      if (angleDepth > 0) continue;

      const cur = tokens[k];
      const next = tokens[k + 1];
      if (!next) return k;
      if (next.type === 'punct' && next.value === ';') return k + 1;
      if (next.hasNewlineBefore) {
        const curIsPrefixOrInfix =
          (cur.type === 'punct' &&
            (cur.value === '|' || cur.value === '&' || cur.value === '?' || cur.value === ':' || cur.value === '=>')) ||
          (cur.type === 'ident' &&
            (cur.value === 'extends' ||
              cur.value === 'keyof' ||
              cur.value === 'typeof' ||
              cur.value === 'readonly' ||
              cur.value === 'infer'));
        const nextIsContinuation =
          (next.type === 'punct' &&
            (next.value === '|' || next.value === '&' || next.value === '?' || next.value === ':' || next.value === '=>')) ||
          (next.type === 'ident' && next.value === 'extends');
        if (!curIsPrefixOrInfix && !nextIsContinuation) {
          return k;
        }
      }
    }
    return tokens.length - 1;
  }

  /**
   * 纯函数定位函数或方法参数 `)` 后的真实函数体 `{`（零副作用、排除三元冒号并遵守 ASI 换行边界）
   */
  private static findFunctionBodyBraceIdx(
    tokens: JsToken[],
    closeParenIdx: number,
    closeIndexOf: (openIdx: number) => number
  ): { bodyBraceIdx: number; returnTypeEndIdx: number } {
    if (tokens[closeParenIdx + 1]?.type === 'punct' && tokens[closeParenIdx + 1].value === '{') {
      return { bodyBraceIdx: closeParenIdx + 1, returnTypeEndIdx: -1 };
    }
    if (
      tokens[closeParenIdx + 1]?.type !== 'punct' ||
      tokens[closeParenIdx + 1].value !== ':' ||
      tokens[closeParenIdx + 1].isTernaryColon
    ) {
      return { bodyBraceIdx: -1, returnTypeEndIdx: -1 };
    }
    let angleDepth = 0;
    let prevExpectsType = true;
    for (let k = closeParenIdx + 2; k < tokens.length; k++) {
      const t = tokens[k];
      if (t.type === 'punct') {
        if (angleDepth === 0 && t.value === ';') {
          return { bodyBraceIdx: -1, returnTypeEndIdx: k };
        }
        if (
          angleDepth === 0 &&
          (t.value === '=' ||
            t.value === '+=' ||
            t.value === '&&' ||
            t.value === '||' ||
            t.value === '??' ||
            t.value === '+' ||
            t.value === '-' ||
            t.value === '!' ||
            t.value === ',' ||
            t.value === '===' ||
            t.value === '!==' ||
            t.value === '==' ||
            t.value === '!=')
        ) {
          return { bodyBraceIdx: -1, returnTypeEndIdx: -1 };
        }
        if (t.value === '<') {
          angleDepth += 1;
          prevExpectsType = true;
          continue;
        }
        if (t.value === '>' && angleDepth > 0) {
          angleDepth -= 1;
          prevExpectsType = false;
        } else if (t.value === '(' || t.value === '[') {
          k = Math.min(tokens.length - 1, closeIndexOf(k));
          prevExpectsType = false;
        } else if (t.value === '{') {
          if (angleDepth === 0 && !prevExpectsType) {
            return { bodyBraceIdx: k, returnTypeEndIdx: k - 1 };
          }
          k = Math.min(tokens.length - 1, closeIndexOf(k));
          prevExpectsType = false;
        } else if (
          t.value === '|' ||
          t.value === '&' ||
          t.value === '=>' ||
          t.value === '?' ||
          t.value === ':' ||
          t.value === '.'
        ) {
          prevExpectsType = true;
          continue;
        } else {
          prevExpectsType = false;
        }
      } else if (
        t.type === 'ident' &&
        (t.value === 'is' ||
          t.value === 'asserts' ||
          t.value === 'extends' ||
          t.value === 'keyof' ||
          t.value === 'typeof' ||
          t.value === 'readonly' ||
          t.value === 'infer')
      ) {
        prevExpectsType = true;
        continue;
      } else {
        prevExpectsType = false;
      }

      if (angleDepth === 0 && !prevExpectsType) {
        const next = tokens[k + 1];
        if (!next) {
          return { bodyBraceIdx: -1, returnTypeEndIdx: k };
        }
        if (next.type === 'punct' && next.value === '{') {
          return { bodyBraceIdx: k + 1, returnTypeEndIdx: k };
        }
        if (next.type === 'punct' && next.value === ';') {
          return { bodyBraceIdx: -1, returnTypeEndIdx: k + 1 };
        }
        if (next.hasNewlineBefore) {
          const nextContinuesType =
            (next.type === 'punct' &&
              (next.value === '|' ||
                next.value === '&' ||
                next.value === '?' ||
                next.value === ':' ||
                next.value === '=>')) ||
            (next.type === 'ident' && (next.value === 'extends' || next.value === 'is'));
          if (!nextContinuesType) {
            return { bodyBraceIdx: -1, returnTypeEndIdx: k };
          }
        }
      }
    }
    return { bodyBraceIdx: -1, returnTypeEndIdx: -1 };
  }

  private static isPlausibleParamListSlice(paramSlice: JsToken[]): boolean {
    if (paramSlice.length === 0) return true;
    const groups = CodeModeInspector.splitTopLevelTokens(paramSlice, ',');
    for (const g of groups) {
      if (g.length === 0) continue;
      let start = 0;
      if (g[0].type === 'punct' && g[0].value === '...') start = 1;
      const head = g[start];
      if (!head) return false;
      if (head.type !== 'ident' && !(head.type === 'punct' && (head.value === '{' || head.value === '['))) {
        return false;
      }
    }
    return true;
  }

  private static findArrowParamCloseParen(
    tokens: JsToken[],
    arrowIdx: number,
    matchingOpen: Int32Array
  ): number {
    const beforeArrow = tokens[arrowIdx - 1];
    if (!beforeArrow) return -1;
    if (beforeArrow.type === 'punct' && beforeArrow.value === ')') {
      const directOpen = matchingOpen[arrowIdx - 1];
      if (directOpen >= 0 && tokens[directOpen - 1]?.value !== ':' && tokens[directOpen - 1]?.value !== '=>') {
        return arrowIdx - 1;
      }
    }
    // 单标识符无括号箭头函数 `x => ...` 绝不可能携带 TS 返回类型注解，立即退出不向前回溯
    if (beforeArrow.type === 'ident') {
      const prev2 = tokens[arrowIdx - 2];
      if (
        !prev2 ||
        beforeArrow.hasNewlineBefore ||
        (prev2.type === 'punct' &&
          (prev2.value === '(' ||
            prev2.value === ',' ||
            prev2.value === '=' ||
            prev2.value === '?' ||
            prev2.value === '=>' ||
            prev2.value === '[' ||
            prev2.value === ';' ||
            prev2.value === '{' ||
            prev2.value === '}' ||
            prev2.value === '&&' ||
            prev2.value === '||' ||
            prev2.value === '??')) ||
        (prev2.type === 'ident' &&
          (prev2.value === 'return' || prev2.value === 'yield' || prev2.value === 'await' || prev2.value === 'async'))
      ) {
        return -1;
      }
    }

    let angleDepth = 0;
    for (let k = arrowIdx - 1; k >= Math.max(1, arrowIdx - 64); k--) {
      const t = tokens[k];
      if (k < arrowIdx - 1 && tokens[k + 1]?.hasNewlineBefore && angleDepth === 0) {
        const nextTok = tokens[k + 1];
        const validBreak =
          (t.type === 'punct' &&
            (t.value === ':' || t.value === '|' || t.value === '&' || t.value === '=>')) ||
          (nextTok.type === 'punct' &&
            (nextTok.value === '|' || nextTok.value === '&' || nextTok.value === '=>'));
        if (!validBreak) return -1;
      }
      if (t.type === 'punct') {
        if (t.value === '(' || t.value === '[' || t.value === '{') {
          return -1;
        }
        if (t.value === '}' || t.value === ']' || t.value === ')') {
          const openIdx = matchingOpen[k];
          if (openIdx < 0) return -1;
          k = openIdx;
          continue;
        }
        if (t.value === '>') {
          angleDepth += 1;
          continue;
        }
        if (t.value === '<' && angleDepth > 0) {
          angleDepth -= 1;
          continue;
        }
        if (
          angleDepth === 0 &&
          t.value === ':' &&
          !t.isTernaryColon &&
          tokens[k - 1]?.type === 'punct' &&
          tokens[k - 1].value === ')'
        ) {
          const openP = matchingOpen[k - 1];
          if (openP < 0) return -1;
          const beforeOpen = tokens[openP - 1];
          const validBeforeOpen =
            !beforeOpen ||
            (beforeOpen.type === 'punct' && beforeOpen.value !== '.' && beforeOpen.value !== '?.') ||
            (beforeOpen.type === 'ident' &&
              (beforeOpen.value === 'async' ||
                beforeOpen.value === 'return' ||
                beforeOpen.value === 'yield' ||
                beforeOpen.value === 'await' ||
                beforeOpen.value === 'export' ||
                beforeOpen.value === 'throw')) ||
            beforeOpen.value === '>';
          if (!validBeforeOpen) return -1;
          if (!CodeModeInspector.isPlausibleParamListSlice(tokens.slice(openP + 1, k - 1))) {
            return -1;
          }
          return k - 1;
        }
        if (
          angleDepth === 0 &&
          (t.isTernaryColon ||
            t.value === ';' ||
            t.value === '=' ||
            t.value === '+=' ||
            t.value === ',' ||
            t.value === '?' ||
            t.value === '&&' ||
            t.value === '||' ||
            t.value === '??' ||
            t.value === '+' ||
            t.value === '-' ||
            t.value === '*' ||
            t.value === '/' ||
            t.value === '!' ||
            t.value === '===' ||
            t.value === '!==' ||
            t.value === '==' ||
            t.value === '!=')
        ) {
          return -1;
        }
      }
    }
    return -1;
  }

  /**
   * 识别 require(...) / await import(...) / (.default) / fs.promises / { ...mod } / Object.assign({}, mod) 等模块引用
   */
  private static resolveModuleSource(
    rhsTokens: JsToken[],
    moduleAliases: ReadonlyMap<string, ModuleKind>,
    requireFnAliases?: ReadonlySet<string>,
    lookupVar?: (name: string) => EvaluatedExpr
  ): ModuleKind | null {
    let toks = CodeModeInspector.unwrapExprWrappers(rhsTokens);
    while (toks[0]?.type === 'ident' && toks[0].value === 'await') {
      toks = CodeModeInspector.unwrapExprWrappers(toks.slice(1));
    }
    // 剥离尾部 .default / ["default"] / .promises / ["promises"] 访问
    while (toks.length >= 3) {
      const step = CodeModeInspector.splitTrailingMemberStep(toks, lookupVar);
      if (
        step &&
        !step.hasUnknownKey &&
        step.names.length === 1 &&
        (step.names[0] === 'default' || step.names[0] === 'promises')
      ) {
        toks = CodeModeInspector.unwrapExprWrappers(step.receiverTokens);
        while (toks[0]?.type === 'ident' && toks[0].value === 'await') {
          toks = CodeModeInspector.unwrapExprWrappers(toks.slice(1));
        }
        continue;
      }
      break;
    }
    if (toks.length === 1 && toks[0].type === 'ident') {
      return moduleAliases.get(toks[0].value) ?? null;
    }
    // 对象展开浅拷贝：{ ...cp } / { a: 1, ...tools }
    if (
      toks.length >= 4 &&
      toks[0].type === 'punct' &&
      toks[0].value === '{' &&
      toks.some((t) => t.type === 'punct' && t.value === '...') &&
      CodeModeInspector.findMatchingBracketOrBrace(toks, 0) === toks.length - 1
    ) {
      const props = CodeModeInspector.splitTopLevelTokens(toks.slice(1, -1), ',');
      for (const prop of props) {
        if (prop.length >= 2 && prop[0].type === 'punct' && prop[0].value === '...') {
          const spreadMod = CodeModeInspector.resolveModuleSource(
            prop.slice(1),
            moduleAliases,
            requireFnAliases,
            lookupVar
          );
          if (spreadMod) return spreadMod;
        }
      }
    }
    // Object.assign({}, tools) / Object["assign"]({}, cp)
    if (
      toks.length >= 5 &&
      toks[0].type === 'ident' &&
      toks[0].value === 'Object' &&
      toks[toks.length - 1]?.value === ')'
    ) {
      const assignStep = CodeModeInspector.readMemberStep(toks, 1, undefined, lookupVar);
      if (
        assignStep &&
        assignStep.names.includes('assign') &&
        toks[assignStep.nextIdx]?.value === '(' &&
        CodeModeInspector.findMatchingParen(toks, assignStep.nextIdx) === toks.length - 1
      ) {
        const assignArgs = CodeModeInspector.splitTopLevelTokens(toks.slice(assignStep.nextIdx + 1, -1), ',');
        for (const arg of assignArgs) {
          const copiedMod = CodeModeInspector.resolveModuleSource(arg, moduleAliases, requireFnAliases, lookupVar);
          if (copiedMod) return copiedMod;
        }
      }
    }
    const isReqName = (name: string) => (requireFnAliases ? requireFnAliases.has(name) : name === 'require');
    if (
      toks.length >= 3 &&
      toks[0].type === 'ident' &&
      (isReqName(toks[0].value) || toks[0].value === 'import') &&
      toks[1].value === '(' &&
      CodeModeInspector.findMatchingParen(toks, 1) === toks.length - 1
    ) {
      const firstArg = CodeModeInspector.splitTopLevelTokens(toks.slice(2, -1), ',')[0] ?? [];
      return CodeModeInspector.resolveRequireOrImportArg(firstArg, lookupVar);
    }
    return null;
  }

  private static isCreateRequireCall(
    rhsTokens: JsToken[],
    moduleAliases: ReadonlyMap<string, ModuleKind>,
    createRequireAliases: ReadonlySet<string>,
    lookupVar?: (name: string) => EvaluatedExpr
  ): boolean {
    const toks = CodeModeInspector.unwrapExprWrappers(rhsTokens);
    if (toks.length < 3 || toks[toks.length - 1]?.value !== ')') return false;
    const openP = CodeModeInspector.findBackwardMatchingParen(toks, toks.length - 1);
    if (openP <= 0) return false;
    const calleeEnd = toks[openP - 1]?.value === '?.' ? openP - 1 : openP;
    const callee = CodeModeInspector.unwrapExprWrappers(toks.slice(0, calleeEnd));
    if (callee.length === 1 && callee[0].type === 'ident' && createRequireAliases.has(callee[0].value)) {
      return true;
    }
    const mStep = CodeModeInspector.splitTrailingMemberStep(callee, lookupVar);
    if (mStep && mStep.names.includes('createRequire')) {
      const recvMod = CodeModeInspector.resolveModuleSource(
        mStep.receiverTokens,
        moduleAliases,
        undefined,
        lookupVar
      );
      if (recvMod === 'module' || recvMod === 'dynamic_mod') {
        return true;
      }
    }
    return false;
  }

  private static isVmExecMethodName(mName: string): boolean {
    return (
      mName === 'runInThisContext' ||
      mName === 'runInNewContext' ||
      mName === 'runInContext' ||
      mName === 'Script' ||
      mName === 'compileFunction'
    );
  }

  /**
   * 仅将解构/形参模式中 `=` 左侧的绑定目标标识符标记进 consumedRefTokenIndices，
   * 跳过计算属性键 `[expr]:` 以保留其内部运行时表达式扫描，同时保留 `= defaultCall()` 右侧调用检查。
   */
  private static markBindingPatternLhsConsumed(
    tokens: JsToken[],
    startIdx: number,
    endIdx: number,
    closeIndexOf: (openIdx: number) => number,
    consumed: Set<number>
  ): void {
    let pDepth = 0;
    let bDepth = 0;
    let cDepth = 0;
    let inDefaultRhs = false;
    for (let k = startIdx; k < endIdx; k++) {
      const t = tokens[k];
      if (t.type === 'punct') {
        if (t.value === '(') pDepth += 1;
        else if (t.value === ')') pDepth = Math.max(0, pDepth - 1);
        else if (t.value === '[' && !inDefaultRhs && pDepth === 0 && bDepth === 0 && cDepth === 0) {
          const closeB = Math.min(endIdx, closeIndexOf(k));
          if (tokens[closeB + 1]?.type === 'punct' && tokens[closeB + 1].value === ':') {
            k = closeB + 1;
            continue;
          }
          CodeModeInspector.markBindingPatternLhsConsumed(tokens, k + 1, closeB, closeIndexOf, consumed);
          k = closeB;
          continue;
        } else if (t.value === '[') bDepth += 1;
        else if (t.value === ']') bDepth = Math.max(0, bDepth - 1);
        else if (t.value === '{' && !inDefaultRhs && pDepth === 0 && bDepth === 0 && cDepth === 0) {
          const closeC = Math.min(endIdx, closeIndexOf(k));
          CodeModeInspector.markBindingPatternLhsConsumed(tokens, k + 1, closeC, closeIndexOf, consumed);
          k = closeC;
          continue;
        } else if (t.value === '{') cDepth += 1;
        else if (t.value === '}') cDepth = Math.max(0, cDepth - 1);
        else if (t.value === ',' && pDepth === 0 && bDepth === 0 && cDepth === 0) {
          inDefaultRhs = false;
          continue;
        } else if (t.value === '=' && pDepth === 0 && bDepth === 0 && cDepth === 0) {
          inDefaultRhs = true;
          continue;
        }
      }
      if (!inDefaultRhs && t.type === 'ident') {
        consumed.add(k);
      }
    }
  }

  private static hasValidMethodLead(
    tokens: JsToken[],
    identIdx: number,
    matchingOpen?: Int32Array,
    allowDecorators = false
  ): boolean {
    let k = identIdx - 1;
    while (k >= 0) {
      const t = tokens[k];
      if (t.type === 'punct' && t.value === '*') {
        k -= 1;
        continue;
      }
      if (
        t.type === 'ident' &&
        (t.value === 'async' ||
          t.value === 'static' ||
          t.value === 'get' ||
          t.value === 'set' ||
          t.value === 'public' ||
          t.value === 'private' ||
          t.value === 'protected' ||
          t.value === 'readonly' ||
          t.value === 'override' ||
          t.value === 'abstract')
      ) {
        k -= 1;
        continue;
      }
      // 在 class 体内允许向前回跨过 `@decorator` 或 `@ns.decorator(...)` 装饰器头部
      if (allowDecorators) {
        let decCursor = k;
        if (tokens[decCursor]?.type === 'punct' && tokens[decCursor].value === ')') {
          const openDecParen = matchingOpen
            ? matchingOpen[decCursor]
            : CodeModeInspector.findBackwardMatchingParen(tokens, decCursor);
          if (openDecParen >= 0) {
            decCursor = openDecParen - 1;
          } else {
            break;
          }
        }
        if (tokens[decCursor]?.type === 'ident') {
          decCursor -= 1;
          while (tokens[decCursor]?.value === '.' && tokens[decCursor - 1]?.type === 'ident') {
            decCursor -= 2;
          }
          if (tokens[decCursor]?.type === 'punct' && tokens[decCursor].value === '@') {
            k = decCursor - 1;
            continue;
          }
        }
      }
      break;
    }
    const lead = tokens[k];
    return (
      lead?.type === 'punct' &&
      (lead.value === '{' || lead.value === ';' || lead.value === ',' || lead.value === '}')
    );
  }

  /**
   * 纯函数判断 class 体或 object 字面量内的 ident[<T>](...)[: Ret] { / ; 是否为方法声明头或类抽象/重载签名（零副作用）
   */
  private static inspectMethodDefinitionHeader(
    tokens: JsToken[],
    identIdx: number,
    openParenIdx: number,
    closeParenIdx: number,
    enclosingBraceKind: BraceKind | undefined,
    closeIndexOf: (openIdx: number) => number,
    matchingOpen?: Int32Array
  ): { bodyBraceIdx: number; overloadEndIdx: number } | null {
    if ((enclosingBraceKind !== 'class' && enclosingBraceKind !== 'object') || closeParenIdx >= tokens.length) {
      return null;
    }
    if (!CodeModeInspector.hasValidMethodLead(tokens, identIdx, matchingOpen, enclosingBraceKind === 'class')) {
      return null;
    }

    const paramGroups = CodeModeInspector.splitTopLevelTokens(tokens.slice(openParenIdx + 1, closeParenIdx), ',');
    for (const pg of paramGroups) {
      if (pg.length === 0) continue;
      const eqIdx = CodeModeInspector.findTopLevelPunct(pg, '=');
      const beforeDefault = eqIdx >= 0 ? pg.slice(0, eqIdx) : pg;
      const colonIdx =
        beforeDefault[0]?.value !== '{' ? CodeModeInspector.findTopLevelPunct(beforeDefault, ':') : -1;
      const lhs = colonIdx >= 0 ? beforeDefault.slice(0, colonIdx) : beforeDefault;
      if (lhs.length === 0) return null;
      for (const lt of lhs) {
        if (lt.type === 'string' || lt.type === 'template' || lt.type === 'other') {
          return null;
        }
      }
    }

    const fnBodyRes = CodeModeInspector.findFunctionBodyBraceIdx(tokens, closeParenIdx, closeIndexOf);
    if (fnBodyRes.bodyBraceIdx > closeParenIdx) {
      return { bodyBraceIdx: fnBodyRes.bodyBraceIdx, overloadEndIdx: -1 };
    }
    if (enclosingBraceKind === 'class') {
      if (fnBodyRes.returnTypeEndIdx >= closeParenIdx + 1) {
        return { bodyBraceIdx: -1, overloadEndIdx: fnBodyRes.returnTypeEndIdx };
      }
      if (tokens[closeParenIdx + 1]?.type === 'punct' && tokens[closeParenIdx + 1].value === ';') {
        return { bodyBraceIdx: -1, overloadEndIdx: closeParenIdx + 1 };
      }
    }
    return null;
  }

  /**
   * 判断表达式是否指向函数实例的 `.constructor` / `["constructor"]`（等价于 Function 构造器）
   */
  private static isFunctionConstructorMember(
    toks: JsToken[],
    evalAliases: ReadonlySet<string>,
    functionCtorAliases: ReadonlySet<string>,
    vmExecFnAliases: ReadonlySet<string>,
    fnAliases: ReadonlyMap<string, unknown>,
    requireFnAliases: ReadonlySet<string>,
    createRequireAliases: ReadonlySet<string>,
    localDeclaredFunctions: ReadonlySet<string>,
    lookupVar?: (name: string) => EvaluatedExpr
  ): boolean {
    const step = CodeModeInspector.splitTrailingMemberStep(toks, lookupVar);
    if (!step || !step.names.includes('constructor')) {
      return false;
    }
    const recv = CodeModeInspector.unwrapExprWrappers(step.receiverTokens);
    if (recv.length === 0) return false;
    if (
      recv[0].value === 'function' ||
      (recv[0].value === 'async' && recv[1]?.value === 'function') ||
      CodeModeInspector.findTopLevelPunct(recv, '=>') >= 0
    ) {
      return true;
    }
    const protoStep = CodeModeInspector.splitTrailingMemberStep(recv, lookupVar);
    if (protoStep && protoStep.names.includes('prototype')) {
      const protoRecv = CodeModeInspector.unwrapExprWrappers(protoStep.receiverTokens);
      if (protoRecv.length === 1 && protoRecv[0].type === 'ident' && functionCtorAliases.has(protoRecv[0].value)) {
        return true;
      }
    }
    if (recv.length === 1 && recv[0].type === 'ident') {
      const rName = recv[0].value;
      if (
        evalAliases.has(rName) ||
        functionCtorAliases.has(rName) ||
        vmExecFnAliases.has(rName) ||
        fnAliases.has(rName) ||
        requireFnAliases.has(rName) ||
        createRequireAliases.has(rName) ||
        localDeclaredFunctions.has(rName) ||
        CodeModeInspector.STANDALONE_SHELL_FN_NAMES.has(rName) ||
        CodeModeInspector.STANDALONE_FILE_FN_NAMES.has(rName)
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * 判断表达式（含括号、逗号表达式、下标属性、`.bind` 或 `(() => {})["constructor"]`）是否指向 eval / Function / vm.runIn*
   */
  private static resolveDynamicEvalRefKind(
    exprTokens: JsToken[],
    moduleAliases: ReadonlyMap<string, ModuleKind>,
    evalAliases: ReadonlySet<string>,
    functionCtorAliases: ReadonlySet<string>,
    vmExecFnAliases: ReadonlySet<string>,
    fnAliases: ReadonlyMap<string, unknown>,
    requireFnAliases: ReadonlySet<string>,
    createRequireAliases: ReadonlySet<string>,
    localDeclaredFunctions: ReadonlySet<string>,
    localUserDefinedNames: ReadonlySet<string>,
    activeShadowedParams: ReadonlySet<string>,
    lookupVar?: (name: string) => EvaluatedExpr
  ): 'eval' | 'function_ctor' | 'vm_exec' | null {
    const peeled = CodeModeInspector.peelTrailingBindCalls(exprTokens, lookupVar);
    let toks = CodeModeInspector.unwrapExprWrappers(peeled.coreTokens);
    const commaParts = CodeModeInspector.splitTopLevelTokens(toks, ',');
    if (commaParts.length > 1) {
      toks = CodeModeInspector.unwrapExprWrappers(commaParts[commaParts.length - 1]);
    }
    if (peeled.hadBind && peeled.boundArgGroups.length > 0) {
      // 若已向 eval / vm 预绑定了首个代码参数，调用侧已直接提取检查，此处仅保留参数置后的 Function 柯里化别名
      const isFnCtor =
        CodeModeInspector.isFunctionConstructorMember(
          toks,
          evalAliases,
          functionCtorAliases,
          vmExecFnAliases,
          fnAliases,
          requireFnAliases,
          createRequireAliases,
          localDeclaredFunctions,
          lookupVar
        ) ||
        (toks.length === 1 &&
          toks[0].type === 'ident' &&
          functionCtorAliases.has(toks[0].value) &&
          !(toks[0].value === 'Function' && (localUserDefinedNames.has('Function') || activeShadowedParams.has('Function'))));
      return isFnCtor ? 'function_ctor' : null;
    }
    if (
      CodeModeInspector.isFunctionConstructorMember(
        toks,
        evalAliases,
        functionCtorAliases,
        vmExecFnAliases,
        fnAliases,
        requireFnAliases,
        createRequireAliases,
        localDeclaredFunctions,
        lookupVar
      )
    ) {
      return 'function_ctor';
    }
    if (toks.length === 1 && toks[0].type === 'ident') {
      const name = toks[0].value;
      if (evalAliases.has(name) && !(name === 'eval' && (localUserDefinedNames.has(name) || activeShadowedParams.has(name)))) {
        return 'eval';
      }
      if (
        functionCtorAliases.has(name) &&
        !(name === 'Function' && (localUserDefinedNames.has(name) || activeShadowedParams.has(name)))
      ) {
        return 'function_ctor';
      }
      if (vmExecFnAliases.has(name)) {
        return 'vm_exec';
      }
    }
    const tailStep = CodeModeInspector.splitTrailingMemberStep(toks, lookupVar);
    if (tailStep) {
      const recv = CodeModeInspector.unwrapExprWrappers(tailStep.receiverTokens);
      if (
        recv.length === 1 &&
        recv[0].type === 'ident' &&
        (recv[0].value === 'globalThis' || recv[0].value === 'global' || recv[0].value === 'window')
      ) {
        if (tailStep.names.includes('eval')) return 'eval';
        if (tailStep.names.includes('Function')) return 'function_ctor';
      }
      const recvMod = CodeModeInspector.resolveModuleSource(recv, moduleAliases, requireFnAliases, lookupVar);
      if (recvMod === 'vm' || recvMod === 'dynamic_mod') {
        if (tailStep.names.some((n) => CodeModeInspector.isVmExecMethodName(n))) {
          return 'vm_exec';
        }
      }
    }
    return null;
  }

  /**
   * 识别 eval(...) / globalThis["eval"](...) / (() => {})["constructor"](...) / Function.bind(...)() / vm["runIn*"](...) 动态执行
   */
  private static matchDynamicCodeEvalAt(
    tokens: JsToken[],
    idx: number,
    moduleAliases: ReadonlyMap<string, ModuleKind>,
    requireFnAliases: ReadonlySet<string>,
    createRequireAliases: ReadonlySet<string>,
    fnAliases: ReadonlyMap<string, unknown>,
    evalAliases: ReadonlySet<string>,
    functionCtorAliases: ReadonlySet<string>,
    vmExecFnAliases: ReadonlySet<string>,
    localDeclaredFunctions: ReadonlySet<string>,
    localUserDefinedNames: ReadonlySet<string>,
    activeShadowedParams: ReadonlySet<string>,
    closeIndexOf: (openIdx: number) => number,
    lookupVar?: (name: string) => EvaluatedExpr
  ): {
    openParenIdx: number;
    consumedEndIdx?: number;
    overrideArgGroups?: JsToken[][];
    forceUnresolved?: boolean;
    argPick: 'first' | 'last';
    callWrapper?: 'direct' | 'call' | 'apply';
  } | null {
    const tok = tokens[idx];
    if (!tok) return null;

    const wrapTail = (
      afterCalleeIdx: number,
      argPick: 'first' | 'last',
      extraUnresolved = false
    ) => {
      const hit = CodeModeInspector.matchCallOrBindTail(tokens, afterCalleeIdx, closeIndexOf, lookupVar);
      if (!hit) return null;
      return {
        openParenIdx: hit.openParenIdx,
        consumedEndIdx: hit.consumedEndIdx,
        overrideArgGroups: hit.overrideArgGroups,
        forceUnresolved: hit.forceUnresolved || extraUnresolved,
        argPick,
        callWrapper: hit.callWrapper,
      };
    };

    // 0. 括号/逗号表达式间接调用或函数字面量 .constructor / ["constructor"]：((0, eval))("...") / (() => {})["constructor"]("...")
    if (tok.type === 'punct' && tok.value === '(') {
      const closeG = closeIndexOf(idx);
      if (closeG > idx + 1 && closeG < tokens.length) {
        const ctorStep = CodeModeInspector.readMemberStep(tokens, closeG + 1, closeIndexOf, lookupVar);
        if (ctorStep && ctorStep.names.includes('constructor')) {
          const hit = wrapTail(ctorStep.nextIdx, 'last');
          if (
            hit &&
            CodeModeInspector.isFunctionConstructorMember(
              tokens.slice(idx, ctorStep.nextIdx),
              evalAliases,
              functionCtorAliases,
              vmExecFnAliases,
              fnAliases,
              requireFnAliases,
              createRequireAliases,
              localDeclaredFunctions,
              lookupVar
            )
          ) {
            return hit;
          }
        }
        const preTail = CodeModeInspector.matchCallOrBindTail(tokens, closeG + 1, closeIndexOf, lookupVar);
        if (preTail) {
          const refKind = CodeModeInspector.resolveDynamicEvalRefKind(
            tokens.slice(idx + 1, closeG),
            moduleAliases,
            evalAliases,
            functionCtorAliases,
            vmExecFnAliases,
            fnAliases,
            requireFnAliases,
            createRequireAliases,
            localDeclaredFunctions,
            localUserDefinedNames,
            activeShadowedParams,
            lookupVar
          );
          if (refKind) {
            return {
              openParenIdx: preTail.openParenIdx,
              consumedEndIdx: preTail.consumedEndIdx,
              overrideArgGroups: preTail.overrideArgGroups,
              forceUnresolved: preTail.forceUnresolved,
              argPick: refKind === 'function_ctor' ? 'last' : 'first',
              callWrapper: preTail.callWrapper,
            };
          }
        }
      }
    }

    // 1. 已知函数标识符上的 .constructor / ["constructor"]：eval["constructor"]("...") / Function["prototype"]["constructor"]("...")
    if (tok.type === 'ident') {
      let cStep = CodeModeInspector.readMemberStep(tokens, idx + 1, closeIndexOf, lookupVar);
      if (cStep && cStep.names.includes('prototype')) {
        cStep = CodeModeInspector.readMemberStep(tokens, cStep.nextIdx, closeIndexOf, lookupVar);
      }
      if (cStep && cStep.names.includes('constructor')) {
        if (
          CodeModeInspector.isFunctionConstructorMember(
            tokens.slice(idx, cStep.nextIdx),
            evalAliases,
            functionCtorAliases,
            vmExecFnAliases,
            fnAliases,
            requireFnAliases,
            createRequireAliases,
            localDeclaredFunctions,
            lookupVar
          )
        ) {
          const hit = wrapTail(cStep.nextIdx, 'last');
          if (hit) return hit;
        }
      }
    }

    // 2. globalThis / global / window 成员访问（兼容点号与方括号下标 globalThis["eval"] / globalThis["Function"]）
    if (
      tok.type === 'ident' &&
      (tok.value === 'globalThis' || tok.value === 'global' || tok.value === 'window') &&
      tokens[idx - 1]?.value !== '.' &&
      tokens[idx - 1]?.value !== '?.'
    ) {
      let gStep = CodeModeInspector.readMemberStep(tokens, idx + 1, closeIndexOf, lookupVar);
      while (
        gStep &&
        !gStep.hasUnknownKey &&
        gStep.names.length === 1 &&
        (gStep.names[0] === 'globalThis' || gStep.names[0] === 'global' || gStep.names[0] === 'window')
      ) {
        gStep = CodeModeInspector.readMemberStep(tokens, gStep.nextIdx, closeIndexOf, lookupVar);
      }
      if (gStep) {
        if (gStep.names.includes('eval')) {
          const hit = wrapTail(gStep.nextIdx, 'first', gStep.hasUnknownKey);
          if (hit) return hit;
        }
        if (gStep.names.includes('Function')) {
          const hit = wrapTail(gStep.nextIdx, 'last', gStep.hasUnknownKey);
          if (hit) return hit;
        }
      }
    }

    // 3. 裸 eval / Function / 别名 / 解构 vm 方法
    if (tok.type === 'ident') {
      const prev = tokens[idx - 1];
      const isBareOrNew =
        !prev ||
        (prev.value !== '.' &&
          prev.value !== '?.' &&
          prev.value !== 'function' &&
          prev.value !== 'const' &&
          prev.value !== 'let' &&
          prev.value !== 'var');

      if (isBareOrNew) {
        const isEvalHit =
          evalAliases.has(tok.value) &&
          !(tok.value === 'eval' && (localUserDefinedNames.has(tok.value) || activeShadowedParams.has(tok.value)));
        const isFnCtorHit =
          functionCtorAliases.has(tok.value) &&
          !(tok.value === 'Function' && (localUserDefinedNames.has(tok.value) || activeShadowedParams.has(tok.value)));
        const isVmFnHit = vmExecFnAliases.has(tok.value);
        if (isEvalHit || isVmFnHit) {
          const hit = wrapTail(idx + 1, 'first');
          if (hit) return hit;
        } else if (isFnCtorHit) {
          const hit = wrapTail(idx + 1, 'last');
          if (hit) return hit;
        }
      }
    }

    // 4. node:vm 模块成员方法：vm.runInThisContext / vm["runInThisContext"] / require("node:vm")["runInNewContext"]
    let vmMod: ModuleKind | undefined;
    let afterObj = idx + 1;
    if (tok.type === 'punct' && tok.value === '(') {
      const closeG = closeIndexOf(idx);
      if (
        closeG > idx + 1 &&
        closeG < tokens.length &&
        CodeModeInspector.readMemberStep(tokens, closeG + 1, closeIndexOf, lookupVar) !== null
      ) {
        const innerMod = CodeModeInspector.resolveModuleSource(
          tokens.slice(idx + 1, closeG),
          moduleAliases,
          requireFnAliases,
          lookupVar
        );
        if (innerMod === 'vm' || innerMod === 'dynamic_mod') {
          vmMod = innerMod;
          afterObj = closeG + 1;
        }
      }
    } else if (tok.type === 'ident') {
      const cand = moduleAliases.get(tok.value);
      if (cand === 'vm' || cand === 'dynamic_mod') {
        vmMod = cand;
        afterObj = idx + 1;
      } else if ((requireFnAliases.has(tok.value) || tok.value === 'import') && tokens[idx + 1]?.value === '(') {
        const closeReq = closeIndexOf(idx + 1);
        if (closeReq > idx + 1 && closeReq < tokens.length) {
          const firstArg = CodeModeInspector.splitTopLevelTokens(tokens.slice(idx + 2, closeReq), ',')[0] ?? [];
          const resolvedMod = CodeModeInspector.resolveRequireOrImportArg(firstArg, lookupVar);
          if (resolvedMod === 'vm' || resolvedMod === 'dynamic_mod') {
            vmMod = resolvedMod;
            afterObj = closeReq + 1;
          }
        }
      }
    }
    if (vmMod === 'vm' || vmMod === 'dynamic_mod') {
      let mStep = CodeModeInspector.readMemberStep(tokens, afterObj, closeIndexOf, lookupVar);
      if (
        mStep &&
        !mStep.hasUnknownKey &&
        mStep.names.length === 1 &&
        mStep.names[0] === 'default'
      ) {
        const subStep = CodeModeInspector.readMemberStep(tokens, mStep.nextIdx, closeIndexOf, lookupVar);
        if (subStep) mStep = subStep;
      }
      if (mStep) {
        if (mStep.names.some((n) => CodeModeInspector.isVmExecMethodName(n))) {
          const hit = wrapTail(mStep.nextIdx, 'first', mStep.hasUnknownKey && vmMod === 'vm');
          if (hit) return hit;
        } else if (vmMod === 'vm' && mStep.hasUnknownKey) {
          const hit = wrapTail(mStep.nextIdx, 'first', true);
          if (hit) return hit;
        }
      }
    }
    return null;
  }

  private static classifyMethod(
    mName: string
  ): { kind: 'shell' | 'file' | 'patch'; methodName: string; isWriteStdin: boolean } | null {
    if (mName === 'apply_patch' || mName === 'ApplyPatch') {
      return { kind: 'patch', methodName: mName, isWriteStdin: false };
    }
    if (CodeModeInspector.SHELL_METHOD_NAMES.has(mName)) {
      return { kind: 'shell', methodName: mName, isWriteStdin: mName === 'write_stdin' };
    }
    if (CodeModeInspector.FILE_METHOD_NAMES.has(mName)) {
      return { kind: 'file', methodName: mName, isWriteStdin: false };
    }
    return null;
  }

  /** 为含未知分支的模块成员访问生成完整能力兜底候选，避免混合已知读取方法时降级为仅检查敏感文件。 */
  private static makeDynamicMethodCandidate(modKind: ModuleKind | 'global'): FnAliasEntry | null {
    if (modKind === 'fs') {
      return { kind: 'file', methodName: '__dynamic__', isWriteStdin: false, forceUnresolved: true };
    }
    if (modKind === 'tools' || modKind === 'global') {
      return { kind: 'shell', methodName: '__dynamic_any__', isWriteStdin: false, forceUnresolved: true };
    }
    if (modKind === 'child_process') {
      return { kind: 'shell', methodName: '__dynamic__', isWriteStdin: false, forceUnresolved: true };
    }
    return null;
  }

  private static mergeFunctionCandidates(candidates: Array<FnAliasEntry | null>): FnAliasEntry | null {
    const all = candidates
      .filter((candidate): candidate is FnAliasEntry => candidate !== null)
      .flatMap((candidate) => [candidate, ...(candidate.alternatives ?? [])]);
    const deduped = new Map<string, FnAliasEntry>();
    for (const candidate of all) {
      const prev = deduped.get(candidate.methodName);
      if (!prev) {
        deduped.set(candidate.methodName, candidate);
      } else {
        deduped.set(candidate.methodName, {
          ...prev,
          forceUnresolved: Boolean(prev.forceUnresolved || candidate.forceUnresolved),
          dynamicMember: prev.dynamicMember ?? candidate.dynamicMember,
        });
      }
    }
    const unique = [...deduped.values()];
    if (!unique.length) return null;
    return { ...unique[0], alternatives: unique.slice(1).map(({ alternatives, ...candidate }) => candidate) };
  }

  /** 未调用的函数引用也要合并所有候选；递归删除与未知模块分支不能只归入敏感文件检查。 */
  private static unresolvedReferenceKind(entry: FnAliasEntry): FnAliasEntry['kind'] | 'both' {
    const candidates = [entry, ...(entry.alternatives ?? [])];
    const shell = candidates.some(
      (c) =>
        c.kind === 'shell' ||
        (c.kind === 'file' &&
          (c.methodName === '__dynamic__' || CodeModeInspector.FS_RECURSIVE_DELETE_METHODS.has(c.methodName)))
    );
    const file = candidates.some((c) => c.kind !== 'shell' || c.methodName === '__dynamic_any__');
    return shell && file ? 'both' : shell ? 'shell' : entry.kind;
  }

  private static classifyStandaloneFnName(
    name: string
  ): { kind: 'shell' | 'file' | 'patch'; methodName: string; isWriteStdin: boolean } | null {
    if (name === 'apply_patch' || name === 'ApplyPatch') {
      return { kind: 'patch', methodName: name, isWriteStdin: false };
    }
    if (CodeModeInspector.STANDALONE_SHELL_FN_NAMES.has(name)) {
      return { kind: 'shell', methodName: name, isWriteStdin: name === 'write_stdin' };
    }
    if (CodeModeInspector.STANDALONE_FILE_FN_NAMES.has(name)) {
      return { kind: 'file', methodName: name, isWriteStdin: false };
    }
    return null;
  }

  /**
   * 解析工具函数引用表达式（兼容点号、方括号下标 `tools["exec_command"]`、`tools[k]`、已有函数别名、全局工具函数与 `.bind(...)`）
   */
  private static resolveFunctionMemberRef(
    exprTokens: JsToken[],
    moduleAliases: ReadonlyMap<string, ModuleKind>,
    fnAliases?: ReadonlyMap<string, FnAliasEntry>,
    requireFnAliases?: ReadonlySet<string>,
    localUserDefinedNames?: ReadonlySet<string>,
    activeShadowedParams?: ReadonlySet<string>,
    lookupVar?: (name: string) => EvaluatedExpr,
    deferDynamicKey = false
  ): FnAliasEntry | null {
    const peeled = CodeModeInspector.peelTrailingBindCalls(exprTokens, lookupVar);
    let toks = CodeModeInspector.unwrapExprWrappers(peeled.coreTokens);
    const commaParts = CodeModeInspector.splitTopLevelTokens(toks, ',');
    if (commaParts.length > 1) {
      toks = CodeModeInspector.unwrapExprWrappers(commaParts[commaParts.length - 1]);
    }

    const withPreBound = (base: FnAliasEntry): FnAliasEntry => {
      const mergedBound = [...(base.preBoundArgGroups ?? []), ...peeled.boundArgGroups];
      return mergedBound.length > 0 ? { ...base, preBoundArgGroups: mergedBound } : base;
    };

    if (toks.length === 1 && toks[0].type === 'ident') {
      const existing = fnAliases?.get(toks[0].value);
      if (existing) return withPreBound(existing);
      if (!localUserDefinedNames?.has(toks[0].value) && !activeShadowedParams?.has(toks[0].value)) {
        const standalone = CodeModeInspector.classifyStandaloneFnName(toks[0].value);
        if (standalone) return withPreBound(standalone);
      }
      return null;
    }

    const step = CodeModeInspector.splitTrailingMemberStep(toks, lookupVar);
    if (!step) return null;

    const recvToks = CodeModeInspector.unwrapExprWrappers(step.receiverTokens);
    if (
      recvToks.length === 1 &&
      recvToks[0].type === 'ident' &&
      (recvToks[0].value === 'globalThis' || recvToks[0].value === 'global' || recvToks[0].value === 'window')
    ) {
      const raw = step.names.map(CodeModeInspector.classifyStandaloneFnName);
      if (raw.some(Boolean) && step.hasUnknownKey) {
        raw.push(CodeModeInspector.makeDynamicMethodCandidate('global'));
      }
      const candidates = CodeModeInspector.mergeFunctionCandidates(raw);
      const dynMember =
        deferDynamicKey && step.dynamicKeyTokens ? { modKind: 'global' as const, keyTokens: step.dynamicKeyTokens } : undefined;
      if (candidates) {
        return withPreBound({
          ...candidates,
          forceUnresolved: Boolean(candidates.forceUnresolved || step.hasUnknownKey),
          ...(dynMember ? { dynamicMember: dynMember } : {}),
        });
      }
      if (dynMember) {
        return withPreBound({
          kind: 'shell',
          methodName: '__deferred_noop__',
          isWriteStdin: false,
          dynamicMember: dynMember,
        });
      }
      return null;
    }

    const mod = CodeModeInspector.resolveModuleSource(recvToks, moduleAliases, requireFnAliases, lookupVar);
    if (!mod) return null;

    const dynMember = deferDynamicKey && step.dynamicKeyTokens ? { modKind: mod, keyTokens: step.dynamicKeyTokens } : undefined;
    if (mod === 'vm') {
      if (dynMember) {
        return withPreBound({
          kind: 'shell',
          methodName: '__deferred_noop__',
          isWriteStdin: false,
          dynamicMember: dynMember,
        });
      }
      return null;
    }

    const rawCandidates: Array<FnAliasEntry | null> = step.names.map(CodeModeInspector.classifyMethod);
    if (step.hasUnknownKey && mod !== 'dynamic_mod') {
      rawCandidates.push(CodeModeInspector.makeDynamicMethodCandidate(mod));
    }
    const candidates = CodeModeInspector.mergeFunctionCandidates(rawCandidates);
    if (candidates) {
      return withPreBound({
        ...candidates,
        forceUnresolved: Boolean(candidates.forceUnresolved || (step.hasUnknownKey && mod !== 'dynamic_mod')),
        ...(dynMember ? { dynamicMember: dynMember } : {}),
      });
    }
    if (dynMember) {
      return withPreBound({
        kind: mod === 'fs' ? 'file' : 'shell',
        methodName: '__deferred_noop__',
        isWriteStdin: false,
        dynamicMember: dynMember,
      });
    }
    return null;
  }

  private static registerDestructuredModuleFns(
    patternTokens: JsToken[],
    modKind: ModuleKind,
    fnAliases: Map<string, FnAliasEntry>,
    moduleAliases?: Map<string, ModuleKind>,
    createRequireAliases?: Set<string>,
    vmExecFnAliases?: Set<string>,
    lookupVar?: (name: string) => EvaluatedExpr,
    deferDynamicKey = false
  ): void {
    const groups = CodeModeInspector.splitTopLevelTokens(patternTokens, ',');
    for (const g of groups) {
      if (g.length === 0) continue;
      if (g[0].type === 'punct' && g[0].value === '...' && g[1]?.type === 'ident') {
        moduleAliases?.set(g[1].value, modKind);
        continue;
      }
      const eqIdx = CodeModeInspector.findTopLevelPunct(g, '=');
      const core = eqIdx >= 0 ? g.slice(0, eqIdx) : g;
      const colonIdx = CodeModeInspector.findTopLevelPunct(core, ':');
      if (colonIdx === -1) {
        if (core.length === 1 && core[0].type === 'ident') {
          if (modKind === 'module' && core[0].value === 'createRequire') {
            createRequireAliases?.add(core[0].value);
          } else if (modKind === 'vm' && CodeModeInspector.isVmExecMethodName(core[0].value)) {
            vmExecFnAliases?.add(core[0].value);
          } else {
            const classified = CodeModeInspector.classifyMethod(core[0].value);
            if (classified) fnAliases.set(core[0].value, classified);
          }
        }
      } else {
        const keySide = core.slice(0, colonIdx);
        let origKeys: string[] = [];
        let hasUnknownKey = false;
        let dynamicKeyTokens: JsToken[] | undefined;
        if (keySide.length === 1 && (keySide[0].type === 'ident' || keySide[0].type === 'string')) {
          origKeys = [keySide[0].value];
        } else if (
          keySide.length >= 2 &&
          keySide[0].type === 'punct' &&
          keySide[0].value === '[' &&
          keySide[keySide.length - 1].type === 'punct' &&
          keySide[keySide.length - 1].value === ']'
        ) {
          const innerKeyTokens = keySide.slice(1, -1);
          const effectiveLookup = lookupVar ?? (() => ({ values: [], hasUnknownPart: true }));
          const ev = CodeModeInspector.evaluateExprTokens(innerKeyTokens, effectiveLookup);
          origKeys = ev.values;
          hasUnknownKey = ev.hasUnknownPart || ev.values.length === 0;
          if (!(innerKeyTokens.length === 1 && innerKeyTokens[0].type === 'string')) {
            dynamicKeyTokens = innerKeyTokens;
          }
        }
        const localSide = core.slice(colonIdx + 1);
        if (
          origKeys.includes('default') &&
          localSide.length >= 2 &&
          localSide[0].value === '{' &&
          localSide[localSide.length - 1].value === '}'
        ) {
          CodeModeInspector.registerDestructuredModuleFns(
            localSide.slice(1, -1),
            modKind,
            fnAliases,
            moduleAliases,
            createRequireAliases,
            vmExecFnAliases,
            lookupVar,
            deferDynamicKey
          );
          continue;
        }
        const localTok = localSide[0];
        if (localTok?.type === 'ident') {
          const candidates: Array<FnAliasEntry | null> = [];
          for (const origKey of origKeys) {
            if (origKey === 'default') {
              moduleAliases?.set(localTok.value, modKind);
            } else if (modKind === 'module' && origKey === 'createRequire') {
              createRequireAliases?.add(localTok.value);
            } else if (modKind === 'vm' && CodeModeInspector.isVmExecMethodName(origKey)) {
              vmExecFnAliases?.add(localTok.value);
            } else {
              const classified = CodeModeInspector.classifyMethod(origKey);
              if (classified) {
                candidates.push(hasUnknownKey && modKind !== 'dynamic_mod' ? { ...classified, forceUnresolved: true } : classified);
              }
            }
          }
          if (hasUnknownKey && modKind !== 'dynamic_mod') {
            candidates.push(CodeModeInspector.makeDynamicMethodCandidate(modKind));
          }
          const combined = CodeModeInspector.mergeFunctionCandidates(candidates);
          const dynMember =
            deferDynamicKey && dynamicKeyTokens ? { modKind, keyTokens: dynamicKeyTokens } : undefined;
          if (combined) {
            fnAliases.set(localTok.value, dynMember ? { ...combined, dynamicMember: dynMember } : combined);
          } else if (dynMember) {
            fnAliases.set(localTok.value, {
              kind: modKind === 'fs' ? 'file' : 'shell',
              methodName: '__deferred_noop__',
              isWriteStdin: false,
              dynamicMember: dynMember,
            });
          }
        }
      }
    }
  }

  private static finalizeResolvedCallMatch(
    base: FnAliasEntry,
    tail: {
      openParenIdx: number;
      consumedEndIdx: number;
      callWrapper: 'direct' | 'call' | 'apply';
      overrideArgGroups?: JsToken[][];
      forceUnresolved?: boolean;
    },
    tokens: JsToken[],
    closeIndexOf?: (openIdx: number) => number,
    extraUnresolved = false
  ): ResolvedCallMatch {
    if (base.alternatives?.length && !base.dynamicMember) {
      const { alternatives, ...primary } = base;
      const resolved = [primary, ...alternatives].map((candidate) => CodeModeInspector.finalizeResolvedCallMatch(
        { ...candidate, preBoundArgGroups: base.preBoundArgGroups ?? candidate.preBoundArgGroups },
        tail, tokens, closeIndexOf, extraUnresolved || Boolean(base.forceUnresolved)
      ));
      return { ...resolved[0], alternatives: resolved.slice(1) };
    }
    const preBound = base.preBoundArgGroups;
    if (preBound && preBound.length > 0) {
      let callGroups: JsToken[][] = [];
      let unresolvedApply = false;
      if (tail.overrideArgGroups) {
        callGroups = tail.overrideArgGroups;
      } else {
        const closeP = closeIndexOf
          ? closeIndexOf(tail.openParenIdx)
          : CodeModeInspector.findMatchingParen(tokens, tail.openParenIdx);
        const rawGroups = CodeModeInspector.splitTopLevelTokens(tokens.slice(tail.openParenIdx + 1, closeP), ',');
        if (tail.callWrapper === 'direct') {
          callGroups = rawGroups.filter((g) => g.length > 0);
        } else if (tail.callWrapper === 'call') {
          callGroups = rawGroups.slice(1).filter((g) => g.length > 0);
        } else {
          const applyArr = rawGroups[1] ?? [];
          if (
            applyArr.length >= 2 &&
            applyArr[0].value === '[' &&
            CodeModeInspector.findMatchingBracketOrBrace(applyArr, 0) === applyArr.length - 1
          ) {
            callGroups = CodeModeInspector.splitTopLevelTokens(applyArr.slice(1, -1), ',').filter((g) => g.length > 0);
          } else {
            unresolvedApply = true;
          }
        }
      }
      return {
        kind: base.kind,
        methodName: base.methodName,
        isWriteStdin: base.isWriteStdin,
        openParenIdx: tail.openParenIdx,
        consumedEndIdx: tail.consumedEndIdx,
        overrideArgTokens: CodeModeInspector.joinArgGroups([...preBound, ...callGroups]),
        callWrapper: 'direct',
        forceUnresolved: base.dynamicMember
          ? Boolean(tail.forceUnresolved || unresolvedApply)
          : Boolean(base.forceUnresolved || tail.forceUnresolved || extraUnresolved || unresolvedApply),
        dynamicMember: base.dynamicMember,
      };
    }

    return {
      kind: base.kind,
      methodName: base.methodName,
      isWriteStdin: base.isWriteStdin,
      openParenIdx: tail.openParenIdx,
      consumedEndIdx: tail.consumedEndIdx,
      overrideArgTokens: tail.overrideArgGroups ? CodeModeInspector.joinArgGroups(tail.overrideArgGroups) : undefined,
      callWrapper: tail.callWrapper,
      forceUnresolved: base.dynamicMember
        ? Boolean(tail.forceUnresolved)
        : Boolean(base.forceUnresolved || tail.forceUnresolved || extraUnresolved),
      dynamicMember: base.dynamicMember,
    };
  }

  /**
   * 识别真实代码位置上的工具/系统调用（统一兼容点号、下标 `?.["prop"]`、`(0, fn)`、模块浅拷贝、解构别名与 `.call`/`.apply`/`.bind`）
   */
  private static matchToolCallAt(
    tokens: JsToken[],
    idx: number,
    moduleAliases: ReadonlyMap<string, ModuleKind>,
    fnAliases: ReadonlyMap<string, FnAliasEntry>,
    requireFnAliases?: ReadonlySet<string>,
    localUserDefinedNames?: ReadonlySet<string>,
    activeShadowedParams?: ReadonlySet<string>,
    closeIndexOf?: (openIdx: number) => number,
    lookupVar?: (name: string) => EvaluatedExpr,
    deferDynamicKey = false
  ): ResolvedCallMatch | null {
    const tok = tokens[idx];
    if (!tok) return null;

    // 0a. 括号包裹模块调用或间接调用：(await import('...'))["execSync"](...) 或 (0, tools["exec_command"])(...)
    let modKind: ModuleKind | undefined;
    let afterObjIdx = idx + 1;
    if (tok.type === 'punct' && tok.value === '(') {
      const closeGroup = closeIndexOf ? closeIndexOf(idx) : CodeModeInspector.findMatchingParen(tokens, idx);
      if (closeGroup > idx + 1 && closeGroup < tokens.length) {
        const peekStep = CodeModeInspector.readMemberStep(tokens, closeGroup + 1, closeIndexOf, lookupVar);
        if (peekStep) {
          const innerMod = CodeModeInspector.resolveModuleSource(
            tokens.slice(idx + 1, closeGroup),
            moduleAliases,
            requireFnAliases,
            lookupVar
          );
          if (
            innerMod === 'tools' ||
            innerMod === 'child_process' ||
            innerMod === 'fs' ||
            innerMod === 'dynamic_mod' ||
            (deferDynamicKey && innerMod === 'vm')
          ) {
            modKind = innerMod;
            afterObjIdx = closeGroup + 1;
          }
        }
        if (!modKind) {
          const tail = CodeModeInspector.matchCallOrBindTail(tokens, closeGroup + 1, closeIndexOf, lookupVar);
          if (tail) {
            const indirectFn = CodeModeInspector.resolveFunctionMemberRef(
              tokens.slice(idx + 1, closeGroup),
              moduleAliases,
              fnAliases,
              requireFnAliases,
              localUserDefinedNames,
              activeShadowedParams,
              lookupVar,
              deferDynamicKey
            );
            if (indirectFn) {
              return CodeModeInspector.finalizeResolvedCallMatch(indirectFn, tail, tokens, closeIndexOf);
            }
          }
        }
      }
      if (!modKind) return null;
    } else if (tok.type !== 'ident') {
      return null;
    }

    // 0b. globalThis / global / window 上的独立工具函数：globalThis["exec_command"](...)
    if (
      !modKind &&
      tok.type === 'ident' &&
      (tok.value === 'globalThis' || tok.value === 'global' || tok.value === 'window') &&
      tokens[idx - 1]?.value !== '.' &&
      tokens[idx - 1]?.value !== '?.'
    ) {
      const gStep = CodeModeInspector.readMemberStep(tokens, idx + 1, closeIndexOf, lookupVar);
      if (gStep) {
        const tail = CodeModeInspector.matchCallOrBindTail(tokens, gStep.nextIdx, closeIndexOf, lookupVar);
        if (tail) {
          if (deferDynamicKey && gStep.dynamicKeyTokens) {
            return CodeModeInspector.finalizeResolvedCallMatch(
              {
                kind: 'shell',
                methodName: '__deferred_noop__',
                isWriteStdin: false,
                dynamicMember: { modKind: 'global', keyTokens: gStep.dynamicKeyTokens },
              },
              tail,
              tokens,
              closeIndexOf,
              false
            );
          }
          const raw = gStep.names.map(CodeModeInspector.classifyStandaloneFnName);
          if (raw.some(Boolean) && gStep.hasUnknownKey) {
            raw.push(CodeModeInspector.makeDynamicMethodCandidate('global'));
          }
          const candidates = CodeModeInspector.mergeFunctionCandidates(raw);
          if (candidates) return CodeModeInspector.finalizeResolvedCallMatch(candidates, tail, tokens, closeIndexOf, gStep.hasUnknownKey);
        }
      }
    }

    // 0c. 直接模块别名或 Inline require(...).execSync(...) / import(...)["execSync"](...)
    if (!modKind && tok.type === 'ident') {
      const candidateMod = activeShadowedParams?.has(tok.value) ? undefined : moduleAliases.get(tok.value);
      if (
        candidateMod === 'tools' ||
        candidateMod === 'child_process' ||
        candidateMod === 'fs' ||
        candidateMod === 'dynamic_mod' ||
        (deferDynamicKey && candidateMod === 'vm')
      ) {
        modKind = candidateMod;
        afterObjIdx = idx + 1;
      }
    }
    const isReqName = (name: string) => (requireFnAliases ? requireFnAliases.has(name) : name === 'require');
    if (!modKind && tok.type === 'ident' && (isReqName(tok.value) || tok.value === 'import') && tokens[idx + 1]?.value === '(') {
      const closeReq = closeIndexOf ? closeIndexOf(idx + 1) : CodeModeInspector.findMatchingParen(tokens, idx + 1);
      if (closeReq > idx + 1 && closeReq < tokens.length) {
        const firstArg = CodeModeInspector.splitTopLevelTokens(tokens.slice(idx + 2, closeReq), ',')[0] ?? [];
        const classifiedMod = CodeModeInspector.resolveRequireOrImportArg(firstArg, lookupVar);
        if (
          classifiedMod === 'child_process' ||
          classifiedMod === 'fs' ||
          classifiedMod === 'dynamic_mod' ||
          (deferDynamicKey && classifiedMod === 'vm')
        ) {
          modKind = classifiedMod;
          afterObjIdx = closeReq + 1;
        }
      }
    }

    // 跳过模块对象后可选的 .default / ["default"] / .promises / ["promises"] 层级
    while (modKind) {
      const subStep = CodeModeInspector.readMemberStep(tokens, afterObjIdx, closeIndexOf, lookupVar);
      if (
        subStep &&
        !subStep.hasUnknownKey &&
        subStep.names.length === 1 &&
        (subStep.names[0] === 'default' ||
          ((modKind === 'fs' || modKind === 'dynamic_mod') && subStep.names[0] === 'promises'))
      ) {
        const peekNext = CodeModeInspector.readMemberStep(tokens, subStep.nextIdx, closeIndexOf, lookupVar);
        if (peekNext) {
          afterObjIdx = subStep.nextIdx;
          continue;
        }
      }
      break;
    }

    // 1. 统一模块成员访问（点号、可选链、方括号下标与计算表达式键）+ .call/.apply/.bind 尾部
    if (modKind) {
      const methodStep = CodeModeInspector.readMemberStep(tokens, afterObjIdx, closeIndexOf, lookupVar);
      if (methodStep) {
        const tail = CodeModeInspector.matchCallOrBindTail(tokens, methodStep.nextIdx, closeIndexOf, lookupVar);
        if (tail) {
          if (deferDynamicKey && methodStep.dynamicKeyTokens) {
            return CodeModeInspector.finalizeResolvedCallMatch(
              {
                kind: modKind === 'fs' ? 'file' : 'shell',
                methodName: '__deferred_noop__',
                isWriteStdin: false,
                dynamicMember: { modKind, keyTokens: methodStep.dynamicKeyTokens },
              },
              tail,
              tokens,
              closeIndexOf,
              false
            );
          }
          if (modKind !== 'vm') {
            const rawCandidates: Array<FnAliasEntry | null> = methodStep.names.map(CodeModeInspector.classifyMethod);
            if (methodStep.hasUnknownKey && modKind !== 'dynamic_mod') {
              rawCandidates.push(CodeModeInspector.makeDynamicMethodCandidate(modKind));
            }
            const candidates = CodeModeInspector.mergeFunctionCandidates(rawCandidates);
            if (candidates) {
              return CodeModeInspector.finalizeResolvedCallMatch(
                candidates,
                tail,
                tokens,
                closeIndexOf,
                methodStep.hasUnknownKey && modKind !== 'dynamic_mod'
              );
            }
          }
        }
      }
    }

    // 2. 解构重命名函数、独立工具函数或 .call/.apply/.bind：run(...) / execSync.bind(null, ...)(...)
    const prev = tokens[idx - 1];
    const isPropertyOrDecl =
      (prev?.type === 'punct' && (prev.value === '.' || prev.value === '?.')) ||
      (prev?.type === 'ident' &&
        (prev.value === 'function' || prev.value === 'const' || prev.value === 'let' || prev.value === 'var'));

    if (tok.type === 'ident' && !isPropertyOrDecl) {
      const aliasHit = fnAliases.get(tok.value);
      const isLocallyShadowed =
        !aliasHit && (Boolean(localUserDefinedNames?.has(tok.value)) || Boolean(activeShadowedParams?.has(tok.value)));
      const standaloneHit: FnAliasEntry | null =
        aliasHit ?? (isLocallyShadowed ? null : CodeModeInspector.classifyStandaloneFnName(tok.value));

      if (standaloneHit) {
        const tail = CodeModeInspector.matchCallOrBindTail(tokens, idx + 1, closeIndexOf, lookupVar);
        if (tail) {
          return CodeModeInspector.finalizeResolvedCallMatch(standaloneHit, tail, tokens, closeIndexOf);
        }
      }
    }

    return null;
  }

  private static skipUninvokedBindChain(
    tokens: JsToken[],
    afterRefIdx: number,
    closeIndexOf?: (openIdx: number) => number,
    lookupVar?: (name: string) => EvaluatedExpr
  ): number {
    let cursor = CodeModeInspector.skipPostfixNonNullBangs(tokens, afterRefIdx);
    const closeOf = (openIdx: number) =>
      closeIndexOf ? closeIndexOf(openIdx) : CodeModeInspector.findMatchingParen(tokens, openIdx);
    while (cursor < tokens.length) {
      if (
        tokens[cursor]?.type === 'ident' &&
        (tokens[cursor].value === 'as' || tokens[cursor].value === 'satisfies') &&
        !tokens[cursor].hasNewlineBefore &&
        cursor + 1 < tokens.length
      ) {
        const typeEnd = CodeModeInspector.findInlineExprTypeEnd(tokens, cursor + 1);
        if (typeEnd >= cursor + 1) {
          cursor = CodeModeInspector.skipPostfixNonNullBangs(tokens, typeEnd + 1);
          continue;
        }
      }
      const bStep = CodeModeInspector.readMemberStep(tokens, cursor, closeIndexOf, lookupVar);
      if (!bStep || !bStep.names.includes('bind')) break;
      const bOpen =
        tokens[bStep.nextIdx]?.value === '('
          ? bStep.nextIdx
          : tokens[bStep.nextIdx]?.value === '?.' && tokens[bStep.nextIdx + 1]?.value === '('
            ? bStep.nextIdx + 1
            : -1;
      if (bOpen < 0) break;
      const bClose = closeOf(bOpen);
      if (bClose <= bOpen || bClose >= tokens.length) break;
      cursor = CodeModeInspector.skipPostfixNonNullBangs(tokens, bClose + 1);
    }
    return cursor;
  }

  /**
   * 排除绝不可能泄漏函数引用的纯布尔/类型判别上下文（typeof fn、!fn、fn === undefined、fn && expr、if (fn)）
   */
  private static isNonEscapingGuardContext(tokens: JsToken[], startIdx: number, endIdx: number): boolean {
    const before = tokens[startIdx - 1];
    const after = tokens[endIdx];
    if (before?.value === 'typeof' || before?.value === '!') {
      return true;
    }
    if (after?.value === '===' || after?.value === '!==' || after?.value === '==' || after?.value === '!=') {
      return true;
    }
    if (
      (before?.value === '===' || before?.value === '!==' || before?.value === '==' || before?.value === '!=') &&
      after?.value !== '.' &&
      after?.value !== '?.' &&
      after?.value !== '[' &&
      after?.value !== '('
    ) {
      return true;
    }
    if (after?.value === '&&') {
      return true;
    }
    if (
      after?.value === ')' &&
      after.afterControlCloseParen &&
      (before?.value === '(' || before?.value === '&&' || before?.value === '||')
    ) {
      return true;
    }
    return false;
  }

  private static matchBareToolFunctionRefAt(
    tokens: JsToken[],
    idx: number,
    moduleAliases: ReadonlyMap<string, ModuleKind>,
    fnAliases?: ReadonlyMap<string, FnAliasEntry>,
    evalAliases?: ReadonlySet<string>,
    functionCtorAliases?: ReadonlySet<string>,
    vmExecFnAliases?: ReadonlySet<string>,
    localUserDefinedNames?: ReadonlySet<string>,
    activeShadowedParams?: ReadonlySet<string>,
    closeIndexOf?: (openIdx: number) => number,
    lookupVar?: (name: string) => EvaluatedExpr,
    directlyInObjectLiteral = false,
    deferDynamicKey = false
  ): { kind: 'shell' | 'file' | 'patch' | 'both' | 'deferred'; endIdx: number; dynamicMember?: DynamicMemberSource } | null {
    const tok = tokens[idx];
    if (!tok || tok.type !== 'ident') return null;

    // 1. 模块成员裸引用（兼容点号、下标 fs["readFileSync"]、fs.promises["readFile"] 与未立即调用的 .bind(fs)）
    const modKind = activeShadowedParams?.has(tok.value) ? undefined : moduleAliases.get(tok.value);
    if (modKind) {
      let cursor = idx + 1;
      while (cursor < tokens.length) {
        const subStep = CodeModeInspector.readMemberStep(tokens, cursor, closeIndexOf, lookupVar);
        if (
          subStep &&
          !subStep.hasUnknownKey &&
          subStep.names.length === 1 &&
          (subStep.names[0] === 'default' ||
            ((modKind === 'fs' || modKind === 'dynamic_mod') && subStep.names[0] === 'promises'))
        ) {
          const peekNext = CodeModeInspector.readMemberStep(tokens, subStep.nextIdx, closeIndexOf, lookupVar);
          if (peekNext) {
            cursor = subStep.nextIdx;
            continue;
          }
        }
        break;
      }
      const mStep = CodeModeInspector.readMemberStep(tokens, cursor, closeIndexOf, lookupVar);
      if (mStep) {
        const afterRefIdx = CodeModeInspector.skipUninvokedBindChain(tokens, mStep.nextIdx, closeIndexOf, lookupVar);
        const isInvokedNext =
          tokens[afterRefIdx]?.value === '(' ||
          (tokens[afterRefIdx]?.value === '?.' && tokens[afterRefIdx + 1]?.value === '(');
        if (!isInvokedNext && !CodeModeInspector.isNonEscapingGuardContext(tokens, idx, afterRefIdx)) {
          if (deferDynamicKey && mStep.dynamicKeyTokens) {
            return {
              kind: 'deferred',
              endIdx: afterRefIdx,
              dynamicMember: { modKind, keyTokens: mStep.dynamicKeyTokens },
            };
          }
          if (
            (modKind === 'vm' || modKind === 'dynamic_mod') &&
            (mStep.names.some((n) => CodeModeInspector.isVmExecMethodName(n)) || (modKind === 'vm' && mStep.hasUnknownKey))
          ) {
            return { kind: 'both', endIdx: afterRefIdx };
          }
          const raw: Array<FnAliasEntry | null> = mStep.names.map(CodeModeInspector.classifyMethod);
          if (mStep.hasUnknownKey && modKind !== 'dynamic_mod') {
            raw.push(CodeModeInspector.makeDynamicMethodCandidate(modKind));
          }
          const candidates = CodeModeInspector.mergeFunctionCandidates(raw);
          if (candidates) {
            return { kind: CodeModeInspector.unresolvedReferenceKind(candidates), endIdx: afterRefIdx };
          }
        }
      }
    }

    // 2. globalThis["eval"] / globalThis["exec_command"] 作为高阶裸回调传参
    if (
      (tok.value === 'globalThis' || tok.value === 'global' || tok.value === 'window') &&
      tokens[idx - 1]?.value !== '.' &&
      tokens[idx - 1]?.value !== '?.'
    ) {
      const gStep = CodeModeInspector.readMemberStep(tokens, idx + 1, closeIndexOf, lookupVar);
      if (gStep) {
        const afterRefIdx = CodeModeInspector.skipUninvokedBindChain(tokens, gStep.nextIdx, closeIndexOf, lookupVar);
        const isInvokedNext =
          tokens[afterRefIdx]?.value === '(' ||
          (tokens[afterRefIdx]?.value === '?.' && tokens[afterRefIdx + 1]?.value === '(');
        if (!isInvokedNext && !CodeModeInspector.isNonEscapingGuardContext(tokens, idx, afterRefIdx)) {
          if (deferDynamicKey && gStep.dynamicKeyTokens) {
            return {
              kind: 'deferred',
              endIdx: afterRefIdx,
              dynamicMember: { modKind: 'global', keyTokens: gStep.dynamicKeyTokens },
            };
          }
          if (gStep.names.includes('eval') || gStep.names.includes('Function')) {
            return { kind: 'both', endIdx: afterRefIdx };
          }
          const raw: Array<FnAliasEntry | null> = gStep.names.map(CodeModeInspector.classifyStandaloneFnName);
          if (raw.some(Boolean) && gStep.hasUnknownKey) {
            raw.push(CodeModeInspector.makeDynamicMethodCandidate('global'));
          }
          const candidates = CodeModeInspector.mergeFunctionCandidates(raw);
          if (candidates) return { kind: CodeModeInspector.unresolvedReferenceKind(candidates), endIdx: afterRefIdx };
        }
      }
    }

    // 3. 解构/赋值函数别名或未遮蔽全局独立工具函数/eval（含未立即调用的 exec_command.bind(null)）
    const prev = tokens[idx - 1];
    const next = tokens[idx + 1];
    const isPropOrDecl =
      prev?.value === '.' ||
      prev?.value === '?.' ||
      prev?.value === 'function' ||
      prev?.value === 'const' ||
      prev?.value === 'let' ||
      prev?.value === 'var' ||
      prev?.value === 'class' ||
      next?.value === '(' ||
      (next?.value === '?.' && tokens[idx + 2]?.value === '(') ||
      next?.value === ':' ||
      next?.value === '=';
    if (!isPropOrDecl) {
      const afterBindIdx = CodeModeInspector.skipUninvokedBindChain(tokens, idx + 1, closeIndexOf, lookupVar);
      const hasUninvokedBind =
        afterBindIdx > idx + 1 &&
        tokens[afterBindIdx]?.value !== '(' &&
        !(tokens[afterBindIdx]?.value === '?.' && tokens[afterBindIdx + 1]?.value === '(');
      const endRefIdx = hasUninvokedBind ? afterBindIdx : idx + 1;
      if (CodeModeInspector.isNonEscapingGuardContext(tokens, idx, endRefIdx)) {
        return null;
      }
      const aliasHit = fnAliases?.get(tok.value);
      if (aliasHit) {
        if (deferDynamicKey && aliasHit.dynamicMember) {
          return { kind: 'deferred', endIdx: endRefIdx, dynamicMember: aliasHit.dynamicMember };
        }
        if (aliasHit.methodName !== '__deferred_noop__') {
          return { kind: CodeModeInspector.unresolvedReferenceKind(aliasHit), endIdx: endRefIdx };
        }
      }
      if (vmExecFnAliases?.has(tok.value)) {
        return { kind: 'both', endIdx: endRefIdx };
      }
      const afterEndTok = tokens[endRefIdx];
      const inObjectValueOrShorthand =
        directlyInObjectLiteral &&
        ((prev?.value === ':' && !prev.isTernaryColon) || prev?.value === '{' || prev?.value === ',') &&
        (afterEndTok?.value === ',' || afterEndTok?.value === '}');
      const inTernaryOrReturnEscape =
        prev?.value === '?' || Boolean(prev?.isTernaryColon) || prev?.value === 'return';
      const inCallbackValueSlot =
        hasUninvokedBind ||
        inObjectValueOrShorthand ||
        inTernaryOrReturnEscape ||
        ((prev?.value === '(' || prev?.value === ',' || prev?.value === '[' || prev?.value === '=>') &&
          (afterEndTok?.value === ')' || afterEndTok?.value === ',' || afterEndTok?.value === ']' || afterEndTok?.value === ';'));
      if (
        inCallbackValueSlot &&
        !localUserDefinedNames?.has(tok.value) &&
        !activeShadowedParams?.has(tok.value)
      ) {
        if (evalAliases?.has(tok.value) || functionCtorAliases?.has(tok.value)) {
          return { kind: 'both', endIdx: endRefIdx };
        }
        const standalone = CodeModeInspector.classifyStandaloneFnName(tok.value);
        if (standalone) {
          return { kind: standalone.kind, endIdx: endRefIdx };
        }
      }
    }
    return null;
  }

  private static extractDestructuredTargetIdents(patternTokens: JsToken[]): Set<string> {
    const out = new Set<string>();
    const groups = CodeModeInspector.splitTopLevelTokens(patternTokens, ',');
    for (const g of groups) {
      if (g.length === 0) continue;
      const eqIdx = CodeModeInspector.findTopLevelPunct(g, '=');
      const core = eqIdx >= 0 ? g.slice(0, eqIdx) : g;
      const colonIdx = CodeModeInspector.findTopLevelPunct(core, ':');
      const targetSlice = colonIdx >= 0 ? core.slice(colonIdx + 1) : core;
      for (const tok of targetSlice) {
        if (tok.type === 'ident' && tok.value !== 'const' && tok.value !== 'let' && tok.value !== 'var') {
          out.add(tok.value);
        }
      }
    }
    return out;
  }

  private static extractAssignedIdents(lhsTokens: JsToken[]): Set<string> {
    const out = new Set<string>();
    for (let i = 0; i < lhsTokens.length; i++) {
      const t = lhsTokens[i];
      if (
        t.type === 'ident' &&
        t.value !== 'const' &&
        t.value !== 'let' &&
        t.value !== 'var' &&
        lhsTokens[i - 1]?.value !== '.' &&
        lhsTokens[i + 1]?.value !== ':'
      ) {
        out.add(t.value);
      }
    }
    return out;
  }

  /**
   * 解析调用入参中的对象字面量 `{ cmd }`, `{ cmd: expr }`, `{ cmd: 'ls', ...payload }`
   */
  private static evaluateObjectArgTokens(
    innerTokens: JsToken[],
    targetKeys: string[],
    lookupVar: (name: string) => EvaluatedExpr,
    allowEmptyPollingStdin: boolean
  ): { values: string[]; unresolved: boolean } {
    if (innerTokens.length === 0) {
      return { values: [], unresolved: false };
    }
    const props = CodeModeInspector.splitTopLevelTokens(innerTokens, ',');
    const values: string[] = [];
    let matchedTargetProp = false;
    let unresolved = false;

    for (const prop of props) {
      if (prop.length === 0) continue;

      if (prop[0].type === 'punct' && prop[0].value === '...') {
        unresolved = true;
        continue;
      }

      if (prop[0].type === 'punct' && prop[0].value === '[') {
        unresolved = true;
        continue;
      }

      const colonIdx = CodeModeInspector.findTopLevelPunct(prop, ':');
      if (colonIdx === -1) {
        if (prop.length === 1 && prop[0].type === 'ident') {
          if (targetKeys.includes(prop[0].value)) {
            matchedTargetProp = true;
            const res = lookupVar(prop[0].value);
            values.push(...res.values);
            if (res.hasUnknownPart || res.values.length === 0) {
              unresolved = true;
            }
          }
          continue;
        }
        // 处理对象 getter 访问器或动态方法属性（如 `{ get cmd() { return 'rm -rf ./dist'; } }` 或 `{ get ['cmd']() { ... } }`）
        const isGetter = prop[0]?.type === 'ident' && prop[0].value === 'get' && prop.length >= 4;
        const accIdx =
          prop[0]?.type === 'ident' && (prop[0].value === 'get' || prop[0].value === 'set' || prop[0].value === 'async')
            ? 1
            : 0;
        const keyTok = prop[accIdx];
        const keyName = keyTok && (keyTok.type === 'ident' || keyTok.type === 'string') ? keyTok.value : '';
        const hitsTargetKey = !keyName || targetKeys.includes(keyName);
        if (hitsTargetKey) {
          matchedTargetProp = true;
          unresolved = true;
          if (isGetter) {
            const openBraceIdx = prop.findIndex((t, idx) => idx > accIdx && t.type === 'punct' && t.value === '{');
            if (openBraceIdx >= 0 && prop[prop.length - 1]?.value === '}') {
              const bodyTokens = prop.slice(openBraceIdx + 1, -1);
              const retIdx = bodyTokens.findIndex((t) => t.type === 'ident' && t.value === 'return');
              if (retIdx >= 0) {
                const endRet = CodeModeInspector.findAssignmentEnd(bodyTokens, retIdx + 1);
                const retExpr = bodyTokens.slice(retIdx + 1, endRet);
                if (retExpr.length > 0) {
                  const ev = CodeModeInspector.evaluateExprTokens(retExpr, lookupVar);
                  values.push(...ev.values);
                }
              }
            }
          }
        }
      } else {
        const keyTok = prop[0];
        const keyName = keyTok && (keyTok.type === 'ident' || keyTok.type === 'string') ? keyTok.value : '';
        if (targetKeys.includes(keyName)) {
          matchedTargetProp = true;
          const valTokens = prop.slice(colonIdx + 1);
          const res = CodeModeInspector.evaluateExprTokens(valTokens, lookupVar);
          values.push(...res.values);
          if (res.hasUnknownPart || res.values.length === 0) {
            unresolved = true;
          }
        }
      }
    }

    if (!matchedTargetProp && !allowEmptyPollingStdin && innerTokens.length > 0 && unresolved) {
      return { values, unresolved: true };
    }
    return { values, unresolved };
  }

  private static splitTopLevelLogicalOrCoal(tokens: JsToken[]): JsToken[][] {
    const out: JsToken[][] = [];
    let pDepth = 0;
    let bDepth = 0;
    let cDepth = 0;
    let start = 0;
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.type === 'punct') {
        if (tok.value === '(') pDepth += 1;
        else if (tok.value === ')') pDepth = Math.max(0, pDepth - 1);
        else if (tok.value === '[') bDepth += 1;
        else if (tok.value === ']') bDepth = Math.max(0, bDepth - 1);
        else if (tok.value === '{') cDepth += 1;
        else if (tok.value === '}') cDepth = Math.max(0, cDepth - 1);
        else if ((tok.value === '||' || tok.value === '??') && pDepth === 0 && bDepth === 0 && cDepth === 0) {
          out.push(tokens.slice(start, i));
          start = i + 1;
        }
      }
    }
    out.push(tokens.slice(start));
    return out;
  }

  /**
   * 静态求值 Token 表达式并严格传播 hasUnknownPart 未知标记（O(N) 剥括号 + 扁平化链式运算符 + 深度护栏，零栈溢出风险）
   */
  private static evaluateExprTokens(
    rawTokens: JsToken[],
    lookupVar: (name: string) => EvaluatedExpr,
    depth = 0
  ): EvaluatedExpr {
    if (depth > 48) {
      return { values: [], hasUnknownPart: true };
    }
    const tokens = CodeModeInspector.unwrapExprWrappers(rawTokens);
    if (tokens.length === 0) {
      return { values: [], hasUnknownPart: true };
    }

    // 0. 顶层链式赋值表达式（如 cmd = other = "rm -rf /"）取最右侧实际值表达式
    const assignIdx = CodeModeInspector.findTopLevelPunct(tokens, '=');
    if (assignIdx > 0 && assignIdx + 1 < tokens.length) {
      return CodeModeInspector.evaluateExprTokens(tokens.slice(assignIdx + 1), lookupVar, depth + 1);
    }

    // 1. 三元表达式 cond ? branchA : branchB
    const qIdx = CodeModeInspector.findTopLevelPunct(tokens, '?');
    if (qIdx > 0) {
      const colonIdx = CodeModeInspector.findTopLevelPunct(tokens.slice(qIdx + 1), ':');
      if (colonIdx >= 0) {
        const realColon = qIdx + 1 + colonIdx;
        const a = CodeModeInspector.evaluateExprTokens(tokens.slice(qIdx + 1, realColon), lookupVar, depth + 1);
        const b = CodeModeInspector.evaluateExprTokens(tokens.slice(realColon + 1), lookupVar, depth + 1);
        const uniqueMerged = Array.from(new Set([...a.values, ...b.values]));
        return {
          values: uniqueMerged.slice(0, 16),
          hasUnknownPart: a.hasUnknownPart || b.hasUnknownPart || uniqueMerged.length > 16,
        };
      }
    }

    // 2. 扁平化逻辑或 / 空值合并链 a || b || c ?? d（单遍拆分循环求值，超 16 项上限严格标记 hasUnknownPart 防止候选值截断漏检）
    const coalGroups = CodeModeInspector.splitTopLevelLogicalOrCoal(tokens);
    if (coalGroups.length > 1) {
      const mergedValues: string[] = [];
      const seenValues = new Set<string>();
      let hasUnknown = false;
      for (const part of coalGroups) {
        const sub = CodeModeInspector.evaluateExprTokens(part, lookupVar, depth + 1);
        if (sub.hasUnknownPart) hasUnknown = true;
        for (const v of sub.values) {
          if (!seenValues.has(v)) {
            seenValues.add(v);
            if (mergedValues.length < 16) {
              mergedValues.push(v);
            } else {
              hasUnknown = true;
            }
          }
        }
      }
      return { values: mergedValues, hasUnknownPart: hasUnknown };
    }

    // 3. 顶层 '+' 拼接
    const plusGroups = CodeModeInspector.splitTopLevelTokens(tokens, '+');
    if (plusGroups.length > 1) {
      let acc: EvaluatedExpr = { values: [''], hasUnknownPart: false };
      for (const part of plusGroups) {
        const sub = CodeModeInspector.evaluateExprTokens(part, lookupVar, depth + 1);
        acc = CodeModeInspector.concatEvaluated(acc, sub);
      }
      return acc;
    }

    // 4. 数组字面量 .join(sep)（完整展开元素与分隔符多候选组合，超上限自动通过 concatEvaluated 标记 hasUnknownPart）
    if (tokens.length >= 5 && tokens[0].type === 'punct' && tokens[0].value === '[') {
      const closeBracket = CodeModeInspector.findMatchingBracketOrBrace(tokens, 0);
      if (
        closeBracket > 0 &&
        tokens[closeBracket + 1]?.value === '.' &&
        tokens[closeBracket + 2]?.type === 'ident' &&
        tokens[closeBracket + 2].value === 'join' &&
        tokens[closeBracket + 3]?.value === '(' &&
        CodeModeInspector.findMatchingParen(tokens, closeBracket + 3) === tokens.length - 1
      ) {
        const sepTokens = tokens.slice(closeBracket + 4, tokens.length - 1);
        const sepEval: EvaluatedExpr =
          sepTokens.length === 0
            ? { values: [','], hasUnknownPart: false }
            : CodeModeInspector.evaluateExprTokens(sepTokens, lookupVar, depth + 1);
        const rawGroups = CodeModeInspector.splitTopLevelTokens(tokens.slice(1, closeBracket), ',');
        const elemGroups =
          rawGroups.length > 0 && rawGroups[rawGroups.length - 1].length === 0
            ? rawGroups.slice(0, -1)
            : rawGroups;
        if (elemGroups.length === 0 || (elemGroups.length === 1 && elemGroups[0].length === 0)) {
          return { values: [''], hasUnknownPart: sepEval.hasUnknownPart || sepEval.values.length === 0 };
        }
        let acc: EvaluatedExpr | null = null;
        for (const eg of elemGroups) {
          let itemEv: EvaluatedExpr;
          if (eg.length === 0) {
            itemEv = { values: [''], hasUnknownPart: false };
          } else if (eg[0].value === '...') {
            itemEv = { values: ['__warden_dyn__'], hasUnknownPart: true };
          } else {
            itemEv = CodeModeInspector.evaluateExprTokens(eg, lookupVar, depth + 1);
          }
          if (acc === null) {
            acc = {
              values: itemEv.values.length > 0 ? itemEv.values : ['__warden_dyn__'],
              hasUnknownPart:
                itemEv.hasUnknownPart ||
                itemEv.values.length === 0 ||
                sepEval.hasUnknownPart ||
                sepEval.values.length === 0,
            };
          } else {
            const withSep = CodeModeInspector.concatEvaluated(acc, sepEval);
            acc = CodeModeInspector.concatEvaluated(withSep, itemEv);
          }
        }
        return acc ?? { values: [''], hasUnknownPart: sepEval.hasUnknownPart };
      }
    }

    // 5. String.raw`...`
    if (
      tokens.length === 4 &&
      tokens[0].type === 'ident' &&
      tokens[0].value === 'String' &&
      tokens[1].value === '.' &&
      tokens[2].type === 'ident' &&
      tokens[2].value === 'raw' &&
      tokens[3].type === 'template'
    ) {
      return CodeModeInspector.evaluateTemplateToken(tokens[3], lookupVar, true, depth + 1);
    }

    // 6. 单一字面量、模板或变量标识符
    if (tokens.length === 1) {
      const only = tokens[0];
      if (only.type === 'string') {
        return { values: [only.value], hasUnknownPart: false };
      }
      if (only.type === 'template') {
        return CodeModeInspector.evaluateTemplateToken(only, lookupVar, Boolean(only.isRawTemplate), depth + 1);
      }
      if (only.type === 'ident') {
        return lookupVar(only.value);
      }
    }

    return { values: [], hasUnknownPart: true };
  }

  private static evaluateTemplateToken(
    tok: JsToken,
    lookupVar: (name: string) => EvaluatedExpr,
    isRaw: boolean,
    depth = 0
  ): EvaluatedExpr {
    if (depth > 48) {
      return { values: [], hasUnknownPart: true };
    }
    if (!tok.segments || tok.segments.length === 0) {
      return { values: [''], hasUnknownPart: false };
    }
    let acc: EvaluatedExpr = { values: [''], hasUnknownPart: false };
    for (const seg of tok.segments) {
      if (seg.kind === 'lit') {
        const text = isRaw ? seg.text : CodeModeInspector.unescapeJsString(seg.text);
        acc = CodeModeInspector.concatEvaluated(acc, { values: [text], hasUnknownPart: false });
      } else {
        const subTokens = CodeModeInspector.tokenizeJs(seg.code);
        const subEval = CodeModeInspector.evaluateExprTokens(subTokens, lookupVar, depth + 1);
        acc = CodeModeInspector.concatEvaluated(acc, subEval);
      }
    }
    return acc;
  }

  private static concatEvaluated(left: EvaluatedExpr, right: EvaluatedExpr): EvaluatedExpr {
    const lVals = left.values.length > 0 ? left.values : ['__warden_dyn__'];
    const rVals = right.values.length > 0 ? right.values : ['__warden_dyn__'];
    const combined: string[] = [];
    let overflowed = false;
    for (const lv of lVals) {
      for (const rv of rVals) {
        if (combined.length < 16) {
          combined.push(lv + rv);
        } else {
          overflowed = true;
        }
      }
    }
    return {
      values: combined,
      hasUnknownPart:
        overflowed ||
        left.hasUnknownPart ||
        right.hasUnknownPart ||
        left.values.length === 0 ||
        right.values.length === 0,
    };
  }

  /**
   * 尝试在源码位置 slashIdx 扫描单行正则字面量 /.../flags（带行内失败水位缓存，严格 O(N)）
   */
  private static tryScanRegexLiteralAt(
    code: string,
    slashIdx: number,
    watermarks: { noSlashBeforeIdx: number; noCloseBracketBeforeIdx: number }
  ): number {
    if (slashIdx < watermarks.noSlashBeforeIdx || code[slashIdx + 1] === '=') {
      return -1;
    }
    let j = slashIdx + 1;
    let inCharClass = false;
    let validRegex = false;
    let abortedByKnownUnclosedBracket = false;
    while (j < code.length && code[j] !== '\n') {
      if (code[j] === '\\' && j + 1 < code.length) {
        j += 2;
        continue;
      }
      if (code[j] === '[') {
        if (j < watermarks.noCloseBracketBeforeIdx) {
          abortedByKnownUnclosedBracket = true;
          break;
        }
        inCharClass = true;
      } else if (code[j] === ']') {
        inCharClass = false;
      } else if (code[j] === '/' && !inCharClass) {
        validRegex = true;
        j += 1;
        while (j < code.length && /[a-z]/i.test(code[j])) j += 1;
        break;
      }
      j += 1;
    }
    if (validRegex) {
      return j;
    }
    if (!abortedByKnownUnclosedBracket) {
      if (inCharClass) watermarks.noCloseBracketBeforeIdx = j;
      else watermarks.noSlashBeforeIdx = j;
    }
    return -1;
  }

  private static peekNextSignificantChar(code: string, fromIdx: number): string {
    let k = fromIdx;
    while (k < code.length) {
      const c = code[k];
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
        k += 1;
        continue;
      }
      if (c === '/' && code[k + 1] === '/') {
        k += 2;
        while (k < code.length && code[k] !== '\n') k += 1;
        continue;
      }
      if (c === '/' && code[k + 1] === '*') {
        k += 2;
        while (k < code.length && !(code[k] === '*' && code[k + 1] === '/')) k += 1;
        k += 2;
        continue;
      }
      return c;
    }
    return '';
  }

  /**
   * 线性时间 JS 词法分词器（精确区分 block / object / class、switch/case 与标签块、{ class: ... } 属性名、for await 后正则并保持 O(N)）
   */
  private static tokenizeJs(code: string): JsToken[] {
    const tokens: JsToken[] = [];
    const controlParenDepthStack: number[] = [];
    const braceKindStack: BraceKind[] = [];
    const braceParenDepthStack: number[] = [];
    const pendingClassParenDepthStack: number[] = [];
    const openTernaries: Array<{ braceLevel: number; parenDepth: number }> = [];
    let parenDepth = 0;
    const regexWatermarks = { noSlashBeforeIdx: -1, noCloseBracketBeforeIdx: -1 };
    let sawNewline = false;
    let i = 0;

    if (code.startsWith('#!')) {
      while (i < code.length && code[i] !== '\n') i += 1;
    }

    const pushToken = (tok: JsToken) => {
      if (sawNewline) {
        tok.hasNewlineBefore = true;
        sawNewline = false;
      }
      tokens.push(tok);
    };

    const canStartRegex = (): boolean => {
      const prev = tokens[tokens.length - 1];
      if (!prev) return true;
      if (prev.afterControlCloseParen || prev.afterBlockOrClassCloseBrace) return true;
      if (prev.type === 'punct') return REGEX_PRECEDING_PUNCT.has(prev.value);
      if (prev.type === 'ident') {
        const prev2 = tokens[tokens.length - 2];
        if (prev2?.type === 'punct' && (prev2.value === '.' || prev2.value === '?.')) {
          return false;
        }
        return REGEX_PRECEDING_KEYWORDS.has(prev.value);
      }
      return false;
    };

    const classifyOpenBrace = (): BraceKind => {
      if (
        pendingClassParenDepthStack.length > 0 &&
        pendingClassParenDepthStack[pendingClassParenDepthStack.length - 1] === parenDepth
      ) {
        pendingClassParenDepthStack.pop();
        return 'class';
      }
      const prev = tokens[tokens.length - 1];
      if (!prev) return 'block';
      if (prev.type === 'punct') {
        if (prev.value === '=>' || prev.value === ')' || prev.value === ';' || prev.value === '}') {
          return 'block';
        }
        if (prev.value === '{') {
          return braceKindStack[braceKindStack.length - 1] === 'block' ? 'block' : 'object';
        }
        if (prev.value === ':') {
          if (prev.isTernaryColon) return 'object';
          const topIdx = braceKindStack.length - 1;
          const directlyInObject =
            topIdx >= 0 && braceKindStack[topIdx] === 'object' && braceParenDepthStack[topIdx] === parenDepth;
          return directlyInObject ? 'object' : 'block';
        }
        return 'object';
      }
      if (prev.type === 'ident') {
        if (
          prev.value === 'else' ||
          prev.value === 'try' ||
          prev.value === 'finally' ||
          prev.value === 'do' ||
          prev.value === 'static'
        ) {
          return 'block';
        }
        if (
          prev.value === 'return' ||
          prev.value === 'yield' ||
          prev.value === 'await' ||
          prev.value === 'throw' ||
          prev.value === 'case' ||
          prev.value === 'of' ||
          prev.value === 'in' ||
          prev.value === 'typeof' ||
          prev.value === 'void' ||
          prev.value === 'delete' ||
          prev.value === 'const' ||
          prev.value === 'let' ||
          prev.value === 'var' ||
          prev.value === 'import' ||
          prev.value === 'export'
        ) {
          return 'object';
        }
        return 'block';
      }
      return 'block';
    };

    while (i < code.length) {
      const ch = code[i];
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        if (ch === '\n' || ch === '\r') sawNewline = true;
        i += 1;
        continue;
      }

      if (ch === '/' && code[i + 1] === '/') {
        i += 2;
        while (i < code.length && code[i] !== '\n') i += 1;
        continue;
      }
      if (ch === '/' && code[i + 1] === '*') {
        i += 2;
        while (i < code.length && !(code[i] === '*' && code[i + 1] === '/')) {
          if (code[i] === '\n' || code[i] === '\r') sawNewline = true;
          i += 1;
        }
        i += 2;
        continue;
      }

      // 正则字面量 /.../flags
      if (ch === '/' && canStartRegex()) {
        const regexEnd = CodeModeInspector.tryScanRegexLiteralAt(code, i, regexWatermarks);
        if (regexEnd > i) {
          pushToken({ type: 'other', value: code.slice(i, regexEnd) });
          i = regexEnd;
          continue;
        }
      }

      if (ch === '"' || ch === "'") {
        let j = i + 1;
        let rawBody = '';
        while (j < code.length) {
          if (code[j] === '\\' && j + 1 < code.length) {
            rawBody += code[j] + code[j + 1];
            j += 2;
            continue;
          }
          if (code[j] === ch) {
            j += 1;
            break;
          }
          rawBody += code[j];
          j += 1;
        }
        pushToken({ type: 'string', value: CodeModeInspector.unescapeJsString(rawBody) });
        i = j;
        continue;
      }

      if (ch === '`') {
        const tpl = CodeModeInspector.readTemplateLiteral(code, i);
        pushToken({ type: 'template', value: '', segments: tpl.segments });
        i = tpl.nextIdx;
        continue;
      }

      // ES2022 私有类成员标识符 #name（扫描为完整单 token，避免拆成 # 与 exec 误触全局 exec）
      if (ch === '#' && i + 1 < code.length && /[a-zA-Z_$]/.test(code[i + 1])) {
        let j = i + 2;
        while (j < code.length && /[\w$]/.test(code[j])) j += 1;
        pushToken({ type: 'ident', value: code.slice(i, j) });
        i = j;
        continue;
      }

      if (/[a-zA-Z_$]/.test(ch)) {
        let j = i + 1;
        while (j < code.length && /[\w$]/.test(code[j])) j += 1;
        const word = code.slice(i, j);
        const prev = tokens[tokens.length - 1];
        if (word === 'class' && prev?.value !== '.' && prev?.value !== '?.') {
          const nextSigChar = CodeModeInspector.peekNextSignificantChar(code, j);
          if (
            nextSigChar !== ':' &&
            nextSigChar !== '=' &&
            nextSigChar !== ',' &&
            nextSigChar !== '}' &&
            nextSigChar !== ')' &&
            nextSigChar !== ';'
          ) {
            pendingClassParenDepthStack.push(parenDepth);
          }
        }
        pushToken({ type: 'ident', value: word });
        i = j;
        continue;
      }

      if (/[0-9]/.test(ch)) {
        let j = i + 1;
        while (j < code.length && /[0-9a-fA-FxXoObBn._]/.test(code[j])) j += 1;
        pushToken({ type: 'other', value: code.slice(i, j) });
        i = j;
        continue;
      }

      const three = code.slice(i, i + 3);
      if (three === '...' || three === '===' || three === '!==') {
        pushToken({ type: 'punct', value: three });
        i += 3;
        continue;
      }
      const two = code.slice(i, i + 2);
      if (
        two === '=>' ||
        two === '+=' ||
        two === '&&' ||
        two === '||' ||
        two === '??' ||
        two === '?.' ||
        two === '==' ||
        two === '!=' ||
        two === '<=' ||
        two === '>=' ||
        two === '++' ||
        two === '--'
      ) {
        pushToken({ type: 'punct', value: two });
        i += 2;
        continue;
      }

      if (ch === '?') {
        openTernaries.push({ braceLevel: braceKindStack.length, parenDepth });
        pushToken({ type: 'punct', value: '?' });
        i += 1;
        continue;
      }

      if (ch === ':') {
        let matchedTernary = false;
        while (
          openTernaries.length > 0 &&
          (openTernaries[openTernaries.length - 1].braceLevel > braceKindStack.length ||
            (openTernaries[openTernaries.length - 1].braceLevel === braceKindStack.length &&
              openTernaries[openTernaries.length - 1].parenDepth > parenDepth))
        ) {
          openTernaries.pop();
        }
        if (
          openTernaries.length > 0 &&
          openTernaries[openTernaries.length - 1].braceLevel === braceKindStack.length &&
          openTernaries[openTernaries.length - 1].parenDepth === parenDepth
        ) {
          openTernaries.pop();
          matchedTernary = true;
        }
        pushToken({ type: 'punct', value: ':', isTernaryColon: matchedTernary });
        i += 1;
        continue;
      }

      if (ch === ';') {
        while (
          pendingClassParenDepthStack.length > 0 &&
          pendingClassParenDepthStack[pendingClassParenDepthStack.length - 1] >= parenDepth
        ) {
          pendingClassParenDepthStack.pop();
        }
        pushToken({ type: 'punct', value: ';' });
        i += 1;
        continue;
      }

      if (ch === '(') {
        const prev = tokens[tokens.length - 1];
        const prev2 = tokens[tokens.length - 2];
        parenDepth += 1;
        if (
          (prev?.type === 'ident' &&
            (prev.value === 'if' || prev.value === 'while' || prev.value === 'for' || prev.value === 'with')) ||
          (prev?.type === 'ident' && prev.value === 'await' && prev2?.type === 'ident' && prev2.value === 'for')
        ) {
          controlParenDepthStack.push(parenDepth);
        }
        pushToken({ type: 'punct', value: '(' });
        i += 1;
        continue;
      }

      if (ch === ')') {
        while (
          pendingClassParenDepthStack.length > 0 &&
          pendingClassParenDepthStack[pendingClassParenDepthStack.length - 1] >= parenDepth
        ) {
          pendingClassParenDepthStack.pop();
        }
        let isControlClose = false;
        if (
          controlParenDepthStack.length > 0 &&
          controlParenDepthStack[controlParenDepthStack.length - 1] === parenDepth
        ) {
          controlParenDepthStack.pop();
          isControlClose = true;
        }
        parenDepth = Math.max(0, parenDepth - 1);
        pushToken({ type: 'punct', value: ')', afterControlCloseParen: isControlClose });
        i += 1;
        continue;
      }

      if (ch === '{') {
        const bKind = classifyOpenBrace();
        braceKindStack.push(bKind);
        braceParenDepthStack.push(parenDepth);
        pushToken({ type: 'punct', value: '{', braceKind: bKind });
        i += 1;
        continue;
      }

      if (ch === '}') {
        while (
          openTernaries.length > 0 &&
          openTernaries[openTernaries.length - 1].braceLevel >= braceKindStack.length
        ) {
          openTernaries.pop();
        }
        braceParenDepthStack.pop();
        const closedKind = braceKindStack.pop();
        const isBlockOrClassClose = closedKind === 'block' || closedKind === 'class';
        pushToken({ type: 'punct', value: '}', afterBlockOrClassCloseBrace: isBlockOrClassClose });
        i += 1;
        continue;
      }

      pushToken({ type: 'punct', value: ch });
      i += 1;
    }

    return tokens;
  }

  /**
   * 非递归跳过 `${...}` 插值表达式主体直至配对闭合 `}`（完整识别注释、引号、嵌套反引号、switch/标签块与 `/.../` 正则字面量）
   */
  private static scanTemplateExprBody(code: string, exprStartIdx: number): number {
    const modeStack: Array<'expr' | 'tpl'> = ['expr'];
    const exprFrames: Array<{
      braceKinds: BraceKind[];
      braceParens: number[];
      ternaries: Array<{ braceLevel: number; parenDepth: number }>;
      ctrlParens: number[];
      parenDepth: number;
      canRegex: boolean;
      lastWord: string;
      prevWord: string;
      lastSig: string;
      lastColonWasTernary: boolean;
    }> = [
      {
        braceKinds: ['block'],
        braceParens: [0],
        ternaries: [],
        ctrlParens: [],
        parenDepth: 0,
        canRegex: true,
        lastWord: '',
        prevWord: '',
        lastSig: '{',
        lastColonWasTernary: false,
      },
    ];
    const regexWatermarks = { noSlashBeforeIdx: -1, noCloseBracketBeforeIdx: -1 };
    let k = exprStartIdx;

    while (k < code.length && modeStack.length > 0) {
      const mode = modeStack[modeStack.length - 1];
      const ch = code[k];
      if (mode === 'tpl') {
        if (ch === '\\' && k + 1 < code.length) {
          k += 2;
          continue;
        }
        if (ch === '`') {
          modeStack.pop();
          if (exprFrames.length > 0) {
            const top = exprFrames[exprFrames.length - 1];
            top.canRegex = false;
            top.prevWord = top.lastWord;
            top.lastWord = '';
            top.lastSig = '`';
            top.lastColonWasTernary = false;
          }
          k += 1;
          continue;
        }
        if (ch === '$' && code[k + 1] === '{') {
          modeStack.push('expr');
          exprFrames.push({
            braceKinds: ['block'],
            braceParens: [0],
            ternaries: [],
            ctrlParens: [],
            parenDepth: 0,
            canRegex: true,
            lastWord: '',
            prevWord: '',
            lastSig: '{',
            lastColonWasTernary: false,
          });
          k += 2;
          continue;
        }
        k += 1;
        continue;
      }

      const frame = exprFrames[exprFrames.length - 1];
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        k += 1;
        continue;
      }
      if (ch === '/' && code[k + 1] === '/') {
        k += 2;
        while (k < code.length && code[k] !== '\n') k += 1;
        continue;
      }
      if (ch === '/' && code[k + 1] === '*') {
        k += 2;
        while (k < code.length && !(code[k] === '*' && code[k + 1] === '/')) k += 1;
        k += 2;
        continue;
      }
      if (ch === '/' && frame.canRegex) {
        const regexEnd = CodeModeInspector.tryScanRegexLiteralAt(code, k, regexWatermarks);
        if (regexEnd > k) {
          frame.canRegex = false;
          frame.prevWord = frame.lastWord;
          frame.lastWord = '';
          frame.lastSig = '/';
          frame.lastColonWasTernary = false;
          k = regexEnd;
          continue;
        }
      }
      if (ch === '"' || ch === "'") {
        const q = ch;
        k += 1;
        while (k < code.length) {
          if (code[k] === '\\' && k + 1 < code.length) {
            k += 2;
            continue;
          }
          if (code[k] === q) {
            k += 1;
            break;
          }
          k += 1;
        }
        frame.canRegex = false;
        frame.prevWord = frame.lastWord;
        frame.lastWord = '';
        frame.lastSig = q;
        frame.lastColonWasTernary = false;
        continue;
      }
      if (ch === '`') {
        modeStack.push('tpl');
        k += 1;
        continue;
      }
      if (ch === '#' && k + 1 < code.length && /[a-zA-Z_$]/.test(code[k + 1])) {
        let j = k + 2;
        while (j < code.length && /[\w$]/.test(code[j])) j += 1;
        frame.prevWord = frame.lastWord;
        frame.lastWord = code.slice(k, j);
        frame.lastSig = 'ident';
        frame.lastColonWasTernary = false;
        frame.canRegex = false;
        k = j;
        continue;
      }
      if (/[a-zA-Z_$]/.test(ch)) {
        let j = k + 1;
        while (j < code.length && /[\w$]/.test(code[j])) j += 1;
        const w = code.slice(k, j);
        const wasPropAccess = frame.lastSig === '.' || frame.lastSig === '?.';
        frame.prevWord = frame.lastWord;
        frame.lastWord = w;
        frame.lastSig = 'ident';
        frame.lastColonWasTernary = false;
        frame.canRegex = !wasPropAccess && REGEX_PRECEDING_KEYWORDS.has(w);
        k = j;
        continue;
      }
      if (/[0-9]/.test(ch)) {
        let j = k + 1;
        while (j < code.length && /[0-9a-fA-FxXoObBn._]/.test(code[j])) j += 1;
        frame.prevWord = frame.lastWord;
        frame.lastWord = '';
        frame.lastSig = 'num';
        frame.lastColonWasTernary = false;
        frame.canRegex = false;
        k = j;
        continue;
      }
      if ((ch === '+' && code[k + 1] === '+') || (ch === '-' && code[k + 1] === '-')) {
        frame.canRegex = false;
        frame.prevWord = frame.lastWord;
        frame.lastWord = '';
        frame.lastSig = ch + ch;
        frame.lastColonWasTernary = false;
        k += 2;
        continue;
      }
      if (ch === '=' && code[k + 1] === '>') {
        frame.canRegex = true;
        frame.prevWord = frame.lastWord;
        frame.lastWord = '';
        frame.lastSig = '=>';
        frame.lastColonWasTernary = false;
        k += 2;
        continue;
      }
      if (ch === '?' && (code[k + 1] === '?' || code[k + 1] === '.')) {
        const twoOp = ch + code[k + 1];
        frame.canRegex = twoOp === '??';
        frame.prevWord = frame.lastWord;
        frame.lastWord = '';
        frame.lastSig = twoOp;
        frame.lastColonWasTernary = false;
        k += 2;
        continue;
      }
      if (ch === '?') {
        frame.ternaries.push({ braceLevel: frame.braceKinds.length, parenDepth: frame.parenDepth });
        frame.canRegex = true;
        frame.prevWord = frame.lastWord;
        frame.lastWord = '';
        frame.lastSig = '?';
        frame.lastColonWasTernary = false;
        k += 1;
        continue;
      }
      if (ch === ':') {
        let isTern = false;
        while (
          frame.ternaries.length > 0 &&
          (frame.ternaries[frame.ternaries.length - 1].braceLevel > frame.braceKinds.length ||
            (frame.ternaries[frame.ternaries.length - 1].braceLevel === frame.braceKinds.length &&
              frame.ternaries[frame.ternaries.length - 1].parenDepth > frame.parenDepth))
        ) {
          frame.ternaries.pop();
        }
        if (
          frame.ternaries.length > 0 &&
          frame.ternaries[frame.ternaries.length - 1].braceLevel === frame.braceKinds.length &&
          frame.ternaries[frame.ternaries.length - 1].parenDepth === frame.parenDepth
        ) {
          frame.ternaries.pop();
          isTern = true;
        }
        frame.canRegex = true;
        frame.prevWord = frame.lastWord;
        frame.lastWord = '';
        frame.lastSig = ':';
        frame.lastColonWasTernary = isTern;
        k += 1;
        continue;
      }
      if (ch === '(') {
        frame.parenDepth += 1;
        if (
          frame.lastSig === 'ident' &&
          (frame.lastWord === 'if' ||
            frame.lastWord === 'while' ||
            frame.lastWord === 'for' ||
            frame.lastWord === 'with' ||
            (frame.lastWord === 'await' && frame.prevWord === 'for'))
        ) {
          frame.ctrlParens.push(frame.parenDepth);
        }
        frame.canRegex = true;
        frame.prevWord = frame.lastWord;
        frame.lastWord = '';
        frame.lastSig = '(';
        frame.lastColonWasTernary = false;
        k += 1;
        continue;
      }
      if (ch === ')') {
        let isCtrl = false;
        if (frame.ctrlParens.length > 0 && frame.ctrlParens[frame.ctrlParens.length - 1] === frame.parenDepth) {
          frame.ctrlParens.pop();
          isCtrl = true;
        }
        frame.parenDepth = Math.max(0, frame.parenDepth - 1);
        frame.canRegex = isCtrl;
        frame.prevWord = frame.lastWord;
        frame.lastWord = '';
        frame.lastSig = ')';
        frame.lastColonWasTernary = false;
        k += 1;
        continue;
      }
      if (ch === '{') {
        let innerKind: BraceKind;
        if (
          frame.lastSig === ')' ||
          frame.lastSig === '=>' ||
          frame.lastSig === ';' ||
          frame.lastSig === '}' ||
          (frame.lastSig === 'ident' &&
            (frame.lastWord === 'else' ||
              frame.lastWord === 'try' ||
              frame.lastWord === 'finally' ||
              frame.lastWord === 'do'))
        ) {
          innerKind = 'block';
        } else if (frame.lastSig === '{') {
          innerKind = frame.braceKinds[frame.braceKinds.length - 1] === 'block' ? 'block' : 'object';
        } else if (frame.lastSig === ':') {
          const topIdx = frame.braceKinds.length - 1;
          innerKind =
            frame.lastColonWasTernary ||
            (topIdx >= 0 && frame.braceKinds[topIdx] === 'object' && frame.braceParens[topIdx] === frame.parenDepth)
              ? 'object'
              : 'block';
        } else if (frame.lastSig === 'ident') {
          innerKind =
            frame.lastWord === 'return' ||
            frame.lastWord === 'yield' ||
            frame.lastWord === 'await' ||
            frame.lastWord === 'throw' ||
            frame.lastWord === 'case' ||
            frame.lastWord === 'of' ||
            frame.lastWord === 'in' ||
            frame.lastWord === 'typeof' ||
            frame.lastWord === 'void' ||
            frame.lastWord === 'delete' ||
            frame.lastWord === 'const' ||
            frame.lastWord === 'let' ||
            frame.lastWord === 'var'
              ? 'object'
              : 'block';
        } else {
          innerKind = 'object';
        }
        frame.braceKinds.push(innerKind);
        frame.braceParens.push(frame.parenDepth);
        frame.canRegex = true;
        frame.prevWord = frame.lastWord;
        frame.lastWord = '';
        frame.lastSig = '{';
        frame.lastColonWasTernary = false;
        k += 1;
        continue;
      }
      if (ch === '}') {
        while (
          frame.ternaries.length > 0 &&
          frame.ternaries[frame.ternaries.length - 1].braceLevel >= frame.braceKinds.length
        ) {
          frame.ternaries.pop();
        }
        frame.braceParens.pop();
        const closed = frame.braceKinds.pop();
        if (frame.braceKinds.length === 0) {
          exprFrames.pop();
          modeStack.pop();
          k += 1;
          continue;
        }
        frame.canRegex = closed === 'block' || closed === 'class';
        frame.prevWord = frame.lastWord;
        frame.lastWord = '';
        frame.lastSig = '}';
        frame.lastColonWasTernary = false;
        k += 1;
        continue;
      }
      if (ch === ']') {
        frame.canRegex = false;
        frame.prevWord = frame.lastWord;
        frame.lastWord = '';
        frame.lastSig = ']';
        frame.lastColonWasTernary = false;
        k += 1;
        continue;
      }
      frame.canRegex = ch !== '.';
      frame.prevWord = frame.lastWord;
      frame.lastWord = '';
      frame.lastSig = ch;
      frame.lastColonWasTernary = false;
      k += 1;
    }
    return k;
  }

  /**
   * 解析模板字面量 `...${expr}...`（${...} 采用感知正则字面量的显式状态栈扫描，零递归深度且不失步）
   */
  private static readTemplateLiteral(
    code: string,
    openBacktickIdx: number
  ): { segments: TemplateSegment[]; nextIdx: number } {
    const segments: TemplateSegment[] = [];
    let lit = '';
    let i = openBacktickIdx + 1;

    while (i < code.length) {
      const ch = code[i];
      if (ch === '\\' && i + 1 < code.length) {
        lit += ch + code[i + 1];
        i += 2;
        continue;
      }
      if (ch === '`') {
        if (lit) segments.push({ kind: 'lit', text: lit });
        return { segments, nextIdx: i + 1 };
      }
      if (ch === '$' && code[i + 1] === '{') {
        if (lit) {
          segments.push({ kind: 'lit', text: lit });
          lit = '';
        }
        const afterExprIdx = CodeModeInspector.scanTemplateExprBody(code, i + 2);
        const exprEnd = code[afterExprIdx - 1] === '}' ? afterExprIdx - 1 : afterExprIdx;
        segments.push({ kind: 'expr', code: code.slice(i + 2, exprEnd) });
        i = afterExprIdx;
        continue;
      }
      lit += ch;
      i += 1;
    }

    if (lit) segments.push({ kind: 'lit', text: lit });
    return { segments, nextIdx: i };
  }

  private static extractParamNames(paramTokens: JsToken[]): Set<string> {
    const out = new Set<string>();
    const groups = CodeModeInspector.splitTopLevelTokens(paramTokens, ',');
    for (const g of groups) {
      const eqIdx = CodeModeInspector.findTopLevelPunct(g, '=');
      const beforeDefault = eqIdx >= 0 ? g.slice(0, eqIdx) : g;
      const colonIdx =
        beforeDefault[0]?.value !== '{' ? CodeModeInspector.findTopLevelPunct(beforeDefault, ':') : -1;
      const lhs = colonIdx >= 0 ? beforeDefault.slice(0, colonIdx) : beforeDefault;
      for (const tok of lhs) {
        if (tok.type === 'ident') {
          out.add(tok.value);
        }
      }
    }
    return out;
  }

  private static findMatchingParen(tokens: JsToken[], openIdx: number): number {
    let depth = 0;
    for (let i = openIdx; i < tokens.length; i++) {
      if (tokens[i].type === 'punct' && tokens[i].value === '(') depth += 1;
      else if (tokens[i].type === 'punct' && tokens[i].value === ')') {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
    return tokens.length;
  }

  private static findBackwardMatchingParen(tokens: JsToken[], closeIdx: number): number {
    let depth = 0;
    for (let i = closeIdx; i >= 0; i--) {
      if (tokens[i].type === 'punct' && tokens[i].value === ')') depth += 1;
      else if (tokens[i].type === 'punct' && tokens[i].value === '(') {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
    return -1;
  }

  private static findMatchingBracketOrBrace(tokens: JsToken[], openIdx: number): number {
    const openCh = tokens[openIdx]?.value;
    const closeCh = openCh === '[' ? ']' : '}';
    let depth = 0;
    for (let i = openIdx; i < tokens.length; i++) {
      if (tokens[i].type === 'punct' && tokens[i].value === openCh) depth += 1;
      else if (tokens[i].type === 'punct' && tokens[i].value === closeCh) {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
    return tokens.length;
  }

  private static findAssignmentEnd(tokens: JsToken[], startIdx: number): number {
    let pDepth = 0;
    let bDepth = 0;
    let cDepth = 0;
    for (let i = startIdx; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.type === 'punct') {
        if (tok.value === '(') pDepth += 1;
        else if (tok.value === ')') {
          if (pDepth === 0) return i;
          pDepth -= 1;
        } else if (tok.value === '[') bDepth += 1;
        else if (tok.value === ']') {
          if (bDepth === 0) return i;
          bDepth -= 1;
        } else if (tok.value === '{') cDepth += 1;
        else if (tok.value === '}') {
          if (cDepth === 0) return i;
          cDepth -= 1;
        } else if ((tok.value === ';' || tok.value === ',') && pDepth === 0 && bDepth === 0 && cDepth === 0) {
          return i;
        }
      }
      if (
        i > startIdx &&
        pDepth === 0 &&
        bDepth === 0 &&
        cDepth === 0 &&
        tok.type === 'ident' &&
        (tok.value === 'const' ||
          tok.value === 'let' ||
          tok.value === 'var' ||
          tok.value === 'await' ||
          tok.value === 'return' ||
          tok.value === 'if' ||
          tok.value === 'for' ||
          tok.value === 'while')
      ) {
        const prev = tokens[i - 1];
        const prevIsBinaryOp =
          prev?.type === 'punct' &&
          (prev.value === '+' ||
            prev.value === '||' ||
            prev.value === '&&' ||
            prev.value === '??' ||
            prev.value === '?' ||
            prev.value === ':' ||
            prev.value === '=' ||
            prev.value === '=>');
        if (!prevIsBinaryOp) {
          return i;
        }
      }
    }
    return tokens.length;
  }

  private static splitTopLevelTokens(tokens: JsToken[], sep: string): JsToken[][] {
    const out: JsToken[][] = [];
    let pDepth = 0;
    let bDepth = 0;
    let cDepth = 0;
    let start = 0;
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.type === 'punct') {
        if (tok.value === '(') pDepth += 1;
        else if (tok.value === ')') pDepth = Math.max(0, pDepth - 1);
        else if (tok.value === '[') bDepth += 1;
        else if (tok.value === ']') bDepth = Math.max(0, bDepth - 1);
        else if (tok.value === '{') cDepth += 1;
        else if (tok.value === '}') cDepth = Math.max(0, cDepth - 1);
        else if (tok.value === sep && pDepth === 0 && bDepth === 0 && cDepth === 0) {
          out.push(tokens.slice(start, i));
          start = i + 1;
        }
      }
    }
    out.push(tokens.slice(start));
    return out;
  }

  private static findTopLevelPunct(tokens: JsToken[], punct: string): number {
    let pDepth = 0;
    let bDepth = 0;
    let cDepth = 0;
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.type === 'punct') {
        if (tok.value === '(') pDepth += 1;
        else if (tok.value === ')') pDepth = Math.max(0, pDepth - 1);
        else if (tok.value === '[') bDepth += 1;
        else if (tok.value === ']') bDepth = Math.max(0, bDepth - 1);
        else if (tok.value === '{') cDepth += 1;
        else if (tok.value === '}') cDepth = Math.max(0, cDepth - 1);
        else if (tok.value === punct && pDepth === 0 && bDepth === 0 && cDepth === 0) {
          return i;
        }
      }
    }
    return -1;
  }

  private static unescapeJsString(body: string): string {
    let out = '';
    for (let i = 0; i < body.length; i++) {
      if (body[i] === '\\' && i + 1 < body.length) {
        const next = body[++i];
        if (next === 'n') out += '\n';
        else if (next === 'r') out += '\r';
        else if (next === 't') out += '\t';
        else if (next === 'x' && /^[0-9a-fA-F]{2}/.test(body.slice(i + 1, i + 3))) {
          out += String.fromCharCode(parseInt(body.slice(i + 1, i + 3), 16));
          i += 2;
        } else if (next === 'u' && body[i + 1] === '{') {
          const closeBrace = body.indexOf('}', i + 2);
          const hex = closeBrace > i + 2 ? body.slice(i + 2, closeBrace) : '';
          if (/^[0-9a-fA-F]{1,6}$/.test(hex)) {
            const cp = parseInt(hex, 16);
            out += cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
            i = closeBrace;
          } else {
            out += next;
          }
        } else if (next === 'u' && /^[0-9a-fA-F]{4}/.test(body.slice(i + 1, i + 5))) {
          out += String.fromCharCode(parseInt(body.slice(i + 1, i + 5), 16));
          i += 4;
        } else if (/^[0-7]$/.test(next)) {
          let oct = next;
          while (oct.length < 3 && i + 1 < body.length && /^[0-7]$/.test(body[i + 1])) {
            oct += body[++i];
          }
          out += String.fromCharCode(parseInt(oct, 8));
        } else {
          out += next;
        }
      } else {
        out += body[i];
      }
    }
    return out;
  }

  /**
   * 提取行首锚定的补丁文件头（兼容 V4A *** Add/Update/Delete File、*** Move to、标准 Unified Diff +++ b/ 以及 Windows 反斜杠路径）
   */
  public static extractPatchHeaders(text: string): string[] {
    const results: string[] = [];
    const v4aRe = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): ([^\r\n"'`]+)/gm;
    let match: RegExpExecArray | null;
    while ((match = v4aRe.exec(text)) !== null) {
      const p = match[1].trim();
      if (p) results.push(p);
    }

    const unifiedRe = /^(?:\+\+\+|---) (?:[ab]\/)?([^\r\n\t"'`]+)/gm;
    while ((match = unifiedRe.exec(text)) !== null) {
      const p = match[1].trim();
      if (p && p !== '/dev/null' && p !== 'dev/null') {
        results.push(p);
      }
    }
    return results;
  }
}
