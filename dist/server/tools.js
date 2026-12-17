import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { TIP_MAX_CHARS } from '../shared/prompt.js';
import { formatCharLimit, notesCapacityNotice, WorkNotesService, WorkRecordService } from './record.js';
import { ensureDir, isInsideWorkspace, normalizePath, stamp } from './paths.js';
import { ChangedBackupStore } from './backup.js';
import { isDeliverableImage, sniffImageMime } from './llm.js';
import { SCENES, enhanceToolDescription, getScene, isSceneId, sceneGuideBlock } from '../shared/scenes.js';
import { DOC_KINDS, OfficeError, OfficeStore, TODO_STATUSES, formatTodoList, isDocKind, todoStatusLabel, todayText } from './office.js';
import { decodeAdaptive, garbleScore } from './psdecode.js';
function err(msg) {
    return { text: msg, isError: true };
}
function ok(msg, display) {
    return { text: msg, isError: false, display };
}
/**
 * 字面量片段替换：只替换第一处，返回新文本与命中次数。
 *
 * 为什么不用 String.prototype.replace(片段, 新文本)：新文本会被当作替换模式解析，
 * 其中「美元符 + and 符号」「美元符 + 反引号」「美元符 + 单引号」「美元符 + 数字」等组合
 * 会被展开成匹配内容或匹配点之后的全文，把原文整段复制进结果（曾把 1300 行的文件写成一式两份）。
 * 这里用 indexOf/slice 拼接，替换文本永远逐字插入。
 */
function replaceLiteralOnce(haystack, find, replacement) {
    // 空片段会让 indexOf 原地踏步成死循环，直接原样返回
    if (!find)
        return { text: haystack, count: 0 };
    const first = haystack.indexOf(find);
    if (first < 0)
        return { text: haystack, count: 0 };
    let count = 0;
    let at = 0;
    while ((at = haystack.indexOf(find, at)) >= 0) {
        count++;
        at += find.length;
    }
    return { text: haystack.slice(0, first) + replacement + haystack.slice(first + find.length), count };
}
/** 字面量片段替换：替换全部匹配处（replace_all 用）。 */
function replaceLiteralAll(haystack, find, replacement) {
    if (!find)
        return { text: haystack, count: 0 };
    const parts = haystack.split(find);
    return { text: parts.join(replacement), count: parts.length - 1 };
}
function asString(v) {
    return typeof v === 'string' ? v : undefined;
}
function asInt(v, def) {
    if (typeof v === 'number' && Number.isFinite(v))
        return Math.trunc(v);
    if (typeof v === 'string') {
        const n = Number.parseInt(v, 10);
        if (Number.isFinite(n))
            return n;
    }
    return def;
}
/** 把模型给的标题清洗成单行短标题：去引号/井号/列表符，压缩空白，最多 24 字。 */
/** 把模型给的标题清洗成单行短标题：去 markdown 强调符与引号，压缩空白，最多 24 字。 */
function cleanSessionTitle(raw) {
    let s = String(raw || '')
        .replace(/\r?\n/g, ' ')
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/^[\s>#\-+•\d.、)（(]+/, '')
        .replace(/[*~`]+/g, '')
        .replace(/["'“”‘’]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    s = s.replace(/^[\s:：,，、;；]+/, '').replace(/[。！？；，、:：\s]+$/g, '').trim();
    return Array.from(s).slice(0, 24).join('').trim();
}
function asBool(v, def) {
    if (typeof v === 'boolean')
        return v;
    if (typeof v === 'string')
        return v.toLowerCase() === 'true';
    return def;
}
/** 把「硬截断」位置回退到 UTF-8 字符边界：返回最后一个完整字符之后的下标（全是连续字节时原样返回）。 */
function safeTextEnd(buf) {
    const n = buf.length;
    if (n === 0)
        return 0;
    let i = n - 1;
    let steps = 0;
    while (i >= 0 && steps < 4 && (buf[i] & 0xc0) === 0x80) {
        i--;
        steps += 1;
    }
    if (i < 0)
        return n;
    const b = buf[i];
    const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
    return i + need <= n ? n : i;
}
function looksBinary(buf) {
    const n = Math.min(buf.length, 4096);
    for (let i = 0; i < n; i++)
        if (buf[i] === 0)
            return true;
    return false;
}
function truncate(s, n) {
    return s.length <= n ? s : s.slice(0, n) + '…';
}
/** PowerShell 单引号字符串转义。 */
function psQuote(s) {
    return "'" + String(s).replace(/'/g, "''") + "'";
}
/**
 * PowerShell 5.1 的三个实测坑与统一修法（对照证据见工作空间 probe-ps*.mjs）：
 * 1) 控制台输出编码是系统 ANSI（中文变 GBK 乱码）→ OutputEncoding / Console.OutputEncoding 设为 UTF-8；
 * 2) 原生命令退出码不会成为 powershell.exe 的退出码（node -e "process.exit(7)" 实测得到 1）→ 尾部透传 $LASTEXITCODE；
 * 3) `>` / `>>` 重定向写 UTF-16LE（14 字节，fffe 头）→ 给 Out-File / Set-Content / Add-Content 设 Encoding=utf8 默认值
 *    （实测：重定向操作符会采用这些默认值；注意写出的 UTF-8 带 BOM）。
 * 行尾一律用 \r\n：命令末尾若是 `# 行注释`，单行拼接会把尾注一起注释掉，退出码就悄悄丢了。
 */
const PS_PRELUDE = [
    "$ProgressPreference='SilentlyContinue'",
    "$ErrorActionPreference='Continue'",
    '[Console]::OutputEncoding=[Text.Encoding]::UTF8',
    '$OutputEncoding=[Text.Encoding]::UTF8',
    "$PSDefaultParameterValues['Out-File:Encoding']='utf8'",
    "$PSDefaultParameterValues['Set-Content:Encoding']='utf8'",
    "$PSDefaultParameterValues['Add-Content:Encoding']='utf8'",
].join('\r\n') + '\r\n';
/**
 * 通道 3 用：把控制台输出编码换回系统 OEM 码页（中文 Windows = 936/GBK）。
 * 场景：脚本/子进程无视 65001 直接按 OEM 写字节，被 PowerShell 用 UTF-8 解出了 U+FFFD
 * （原始字节已不可逆）→ 只能按 OEM 码页重跑一次，让 PowerShell 正确解这些字节。
 * 其余（Out-File/Set-Content/Add-Content 的 utf8）与 PS_PRELUDE 保持一致。
 */
const PS_OEM_PRELUDE = [
    "$ProgressPreference='SilentlyContinue'",
    "$ErrorActionPreference='Continue'",
    '$__caOemEnc=[Text.Encoding]::GetEncoding([int][Globalization.CultureInfo]::CurrentCulture.TextInfo.OEMCodePage)',
    '[Console]::OutputEncoding=$__caOemEnc',
    '$OutputEncoding=$__caOemEnc',
    "$PSDefaultParameterValues['Out-File:Encoding']='utf8'",
    "$PSDefaultParameterValues['Set-Content:Encoding']='utf8'",
    "$PSDefaultParameterValues['Add-Content:Encoding']='utf8'",
].join('\r\n') + '\r\n';
/**
 * 对一次 powershell 运行的 stdout/stderr 做乱码自适应解码：
 * 通道 1 UTF-8（干净就原样返回）→ 通道 2 对同一份原始字节改按 UTF-16LE / GBK（含逐行混合）重解码。
 * 失败/无 raw 时退回已解码文本（score 照算，交给调用方决定要不要走通道 3）。
 */
function decodePsRun(res) {
    const out = res.rawStdout
        ? decodeAdaptive(res.rawStdout)
        : { text: res.stdout, channel: 'utf8', score: garbleScore(res.stdout) };
    const err = res.rawStderr
        ? decodeAdaptive(res.rawStderr)
        : { text: res.stderr, channel: 'utf8', score: garbleScore(res.stderr) };
    const chans = Array.from(new Set([out.channel, err.channel].filter((c) => c !== 'utf8')));
    const channel = chans.length === 0 ? 'utf8' : chans.length === 1 ? chans[0] : 'mixed';
    // forced 时 Proc 会往 stderr 末尾补一句说明（字符串、不在原始字节里），要补回
    const stderr = res.rawStderr ? err.text + (res.extra || '') : err.text;
    return { stdout: out.text, stderr, score: out.score + err.score, channel };
}
const PS_DECODE_CHANNEL_LABEL = {
    gbk: 'GBK（cp936）',
    utf16le: 'UTF-16LE',
    mixed: '逐行混合解码（UTF-8 / GBK）',
};
/** 编码自适应注脚：没切换且干净时返回空串。 */
function psDecodeNote(dec, rerun) {
    if (rerun) {
        return ('（编码自适应：原始输出按 UTF-8 / GBK 重解码仍疑似乱码，已改用系统 OEM 控制台编码重跑一次脚本并重新解码' +
            (dec.score > 0 ? '（仍有残余乱码，请检查脚本里显式设置的编码）' : '') +
            '）');
    }
    if (dec.score > 0) {
        return '（编码自适应：检测到输出疑似乱码，已尝试 UTF-8 → UTF-16LE → GBK（含逐行混合）重解码仍未完全恢复，下面是原文）';
    }
    if (dec.channel !== 'utf8') {
        return ('（编码自适应：检测到原始输出疑似乱码，已自动改用 ' +
            (PS_DECODE_CHANNEL_LABEL[dec.channel] || dec.channel) +
            ' 重新解码原始字节）');
    }
    return '';
}
/** 透传原生命令退出码；$LASTEXITCODE 为 $null（纯 cmdlet 脚本）时不改退出码。 */
const PS_EXIT_TAIL = '\r\n$__caLast = $LASTEXITCODE\r\nif ($null -ne $__caLast) { exit $__caLast }\r\n';
/**
 * 无 BOM 的 UTF-8 写文件 helper：`>` 与 Out-File 修好后写出的 UTF-8 仍带 BOM，
 * JSON / CSV 的消费方（JSON.parse 等）会因此报错，需要无 BOM 时用本函数。
 */
const PS_HELPER_FUNCS = [
    'function Write-Utf8File { param([string]$Path,[string]$Text,[switch]$Append)',
    '  $enc = New-Object System.Text.UTF8Encoding($false)',
    '  if ($Append) { [IO.File]::AppendAllText($Path, $Text, $enc) } else { [IO.File]::WriteAllText($Path, $Text, $enc) }',
    '}',
].join('\r\n') + '\r\n';
/** 只加编码修复、不带退出码尾注（给内部 powershell 调用用，避免被上次的 $LASTEXITCODE 干扰）。 */
function psPrefix(script) {
    return PS_PRELUDE + script;
}
/** 完整包装：编码修复 + 脚本 + 退出码透传。 */
function psWrap(script) {
    return PS_PRELUDE + script + PS_EXIT_TAIL;
}
/** HTML → 纯文本（保留段落与链接文本，去掉脚本与样式）。 */
function htmlToText(html) {
    let s = html.replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(p|div|li|tr|h[1-6]|section|article|header|footer)>/gi, '\n')
        .replace(/<li[^>]*>/gi, '- ')
        .replace(/<[^>]+>/g, ' ');
    s = s.replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;/g, "'");
    return s.replace(/[ \t]+/g, ' ').replace(/\n\s*\n\s*\n+/g, '\n\n').trim();
}
/**
 * 击杀进程树后等 close 事件的宽限期（毫秒）。
 * 孙进程可能仍持有 stdout/stderr 管道句柄（taskkill /T 未必清得干净），
 * 一旦如此 close 永不到来，结果就永远结算不了——超时后必须兜底。
 */
const KILL_GRACE_MS = 3000;
/** 启动子进程并收集输出（输出上限 512KB，超时或中断会 kill）。 */
/** 单个子进程的实时句柄：结束前也能读当前输出，可强杀整棵进程树。 */
class Proc {
    child = null;
    outText = '';
    errText = '';
    done = false;
    code = null;
    timedOut = false;
    forced = false;
    truncated = false;
    /** 由构造函数注入：击杀后布防强制结算。 */
    forceKillHook = null;
    result;
    constructor(cmd, args, opts = {}) {
        let resolveResult = () => { };
        this.result = new Promise((res) => {
            resolveResult = res;
        });
        const outDecoder = new StringDecoder('utf8');
        const errDecoder = new StringDecoder('utf8');
        const captureRaw = !!opts.captureRaw;
        const rawOut = [];
        const rawErr = [];
        const limit = 512 * 1024;
        let outBytes = 0;
        let errBytes = 0;
        let timer = null;
        let forceTimer = null;
        let onAbort = null;
        const finish = (code, extra = '') => {
            if (this.done)
                return;
            this.done = true;
            this.code = code;
            if (timer)
                clearTimeout(timer);
            if (forceTimer) {
                clearTimeout(forceTimer);
                forceTimer = null;
            }
            if (opts.signal && onAbort)
                opts.signal.removeEventListener('abort', onAbort);
            if (!this.truncated) {
                this.outText += outDecoder.end();
                this.errText += errDecoder.end();
            }
            resolveResult({
                code,
                stdout: this.outText,
                stderr: this.errText + extra,
                timedOut: this.timedOut,
                forced: this.forced,
                rawStdout: captureRaw ? Buffer.concat(rawOut) : undefined,
                rawStderr: captureRaw ? Buffer.concat(rawErr) : undefined,
                extra: extra || undefined,
            });
        };
        // 击杀后兜底结算：正常情况下 close 几十毫秒内就来并清掉这个定时器；
        // 万一孙进程占着管道不放（chrome 的 crashpad/gpu 子进程就是典型），
        // 也不会让调用方无限挂起。
        const armForceFinish = () => {
            if (forceTimer || this.done)
                return;
            const t = setTimeout(() => {
                forceTimer = null;
                if (this.done)
                    return;
                this.forced = true;
                finish(this.code ?? -1, '\n（进程树已终止，但输出管道仍被占用，已在击杀后 ' +
                    Math.round(KILL_GRACE_MS / 1000) +
                    ' 秒强制结算）');
            }, KILL_GRACE_MS);
            t.unref();
            forceTimer = t;
        };
        this.forceKillHook = armForceFinish;
        onAbort = () => this.killTree();
        try {
            // 非 Windows：让子进程自成进程组（pgid === pid），killTree 才能对整组发信号，
            // 连已经 reparent 到 init 的孙进程一起杀掉；Windows 仍用 taskkill /T 枚举进程树，选项不变。
            this.child = spawn(cmd, args, {
                cwd: opts.cwd,
                windowsHide: true,
                detached: process.platform !== 'win32',
                stdio: ['pipe', 'pipe', 'pipe'],
            });
        }
        catch (e) {
            this.done = true;
            this.code = -1;
            resolveResult({ code: -1, stdout: '', stderr: e instanceof Error ? e.message : String(e), timedOut: false });
            return;
        }
        const child = this.child;
        timer = setTimeout(() => {
            this.timedOut = true;
            this.killTree();
        }, Math.max(1000, opts.timeoutMs ?? 60_000));
        if (opts.signal) {
            if (opts.signal.aborted)
                onAbort();
            else
                opts.signal.addEventListener('abort', onAbort, { once: true });
        }
        child.stdout?.on('data', (b) => {
            if (outBytes >= limit) {
                this.truncated = true;
                return;
            }
            outBytes += b.length;
            if (captureRaw)
                rawOut.push(Buffer.from(b));
            this.outText += outDecoder.write(b);
        });
        child.stderr?.on('data', (b) => {
            if (errBytes >= limit)
                return;
            errBytes += b.length;
            if (captureRaw)
                rawErr.push(Buffer.from(b));
            this.errText += errDecoder.write(b);
        });
        child.on('error', (e) => finish(-1, '\n' + e.message));
        child.on('close', (code) => finish(code ?? 0));
        try {
            if (opts.stdin !== undefined)
                child.stdin?.write(opts.stdin);
            child.stdin?.end();
        }
        catch {
            /* ignore */
        }
    }
    /** 强杀整棵进程树：Windows 用 taskkill /T /F；其他平台对进程组发 SIGKILL（含孙进程）。 */
    killTree() {
        const child = this.child;
        if (!child || this.done)
            return;
        if (process.platform === 'win32' && child.pid) {
            try {
                spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
            }
            catch {
                /* ignore */
            }
        }
        else if (child.pid && child.pid > 1) {
            // 子进程以 detached 启动，自身即进程组组长，负 pid 一次清掉整组；
            // 直接 child.kill('SIGKILL') 只能杀直接子进程，孙进程会逃逸并被 reparent 到 init。
            try {
                process.kill(-child.pid, 'SIGKILL');
            }
            catch {
                /* 进程组已不存在时继续走下面的单进程兜底 */
            }
        }
        try {
            child.kill('SIGKILL');
        }
        catch {
            /* ignore */
        }
        // 布防强制结算：close 事件若因管道被占用而永不到来，宽限期后也能把结果交出去
        this.forceKillHook?.();
    }
}
/** 启动子进程并收集输出（结束才返回；调用方也可以直接用 Proc 拿实时句柄）。 */
function runProcess(cmd, args, opts = {}) {
    return new Proc(cmd, args, opts).result;
}
/**
 * 删除类命令的强特征：exec_command 命中即拒绝。
 * 删除文件/目录唯一合法的途径是 delete_path（设置里可要求每次删除先请用户确认），
 * 这里只认「明显在删东西」的写法，不走字面全匹配，避免把普通文本当命令拦掉。
 */
const DELETE_COMMAND_PATTERNS = [
    // 命令位置（行首 / ; | & ( 换行）后的删除命令，且后面确实跟着参数
    { re: /(^|[;&|(\n])\s*(remove-item|rmdir|rd|del|erase|rm|unlink)\s+[-\w$\/*.]/i, label: '删除命令（Remove-Item / del / rd / rm / unlink）' },
    { re: /\bremove-item\b/i, label: 'Remove-Item' },
    { re: /\brm\s+-[rf]{1,2}\b/i, label: 'rm -rf' },
    { re: /\bdel\s+\/[fsqa]/i, label: 'del /f' },
    { re: /\bclear-content\b/i, label: 'Clear-Content（清空文件内容）' },
    { re: /\bgit\s+(rm|clean)\b/i, label: 'git rm / git clean' },
    { re: /\bfs\.(rm|rmdir|unlink)(sync)?\s*\(/i, label: 'Node 删除 API（fs.rm / fs.unlink）' },
    { re: /\bfs\.promises\.(rm|rmdir|unlink)\s*\(/i, label: 'Node 删除 API（fs.promises.rm）' },
    { re: /\bshutil\.rmtree\s*\(/i, label: 'Python shutil.rmtree' },
    { re: /\bos\.(remove|unlink|rmdir)\s*\(/i, label: 'Python os.remove / os.unlink' },
    { re: /\[(io\.|system\.io\.)?(file|directory)[^\]]*\]::delete/i, label: '.NET Delete API' },
    // 任意对象的删除式方法调用（含 require('fs').rmSync(...) 这类绕开 fs. 前缀的写法）
    { re: /\.(rm|rmdir|unlink)(sync)?\s*\(/i, label: '删除 API 调用（.rm / .rmdir / .unlink）' },
];
/** 命令里是否包含删除手法；命中返回特征说明，否则 null。 */
function detectDeleteCommand(command) {
    for (const p of DELETE_COMMAND_PATTERNS) {
        if (p.re.test(command))
            return p.label;
    }
    return null;
}
/** 解析多行路径列表（忽略空行与注释）。 */
function parsePathList(raw) {
    return (raw || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s && !s.startsWith('#'))
        .map((s) => normalizePath(s));
}
/** 同时运行的后台任务上限与已完成任务保留数。 */
const MAX_RUNNING_JOBS = 12;
const KEEP_FINISHED_JOBS = 10;
/** read_file 单次读取上限（字节）：默认窗口 262144，上限防止一次返回撑爆上下文。 */
const READ_FILE_MAX_BYTES = 1024 * 1024;
/** 截断时最多回退多少字节以对齐到行首（回退过多会让单页有效内容变少）。 */
const READ_LINE_ALIGN_SLACK = 4096;
export class ToolExecutor {
    settings;
    native;
    tips;
    /**
     * 跨会话执行器共享的状态：目标窗口 + 改动前备份仓库。
     * 多会话并行时所有会话面对的是同一台桌面、同一个工作空间：各持一份会导致
     * 「A 会话选完窗口，B 会话与 /api/state 仍看到旧目标」。默认自持，服务级执行器
     * 用 shareDesktopState() 让按会话创建的执行器共享同一份引用。
     */
    ownSharedState = { target: null, backups: null };
    sharedState = null;
    get shared() {
        return this.sharedState ?? this.ownSharedState;
    }
    /** 与另一个执行器共享目标窗口与备份仓库（多会话并行；调用方通常传服务级执行器）。 */
    shareDesktopState(owner) {
        this.sharedState = owner.shared;
    }
    /** 当前目标窗口（多会话共享：任何会话选定后其它会话立即看到同一目标）。 */
    get targetInfo() {
        return this.shared.target;
    }
    set targetInfo(v) {
        this.shared.target = v;
    }
    origin = { hwnd: '', x: 0, y: 0, at: 0 };
    session = { id: '', title: '', recordPath: '', notesPath: '', sharedNotes: false, subSession: false };
    /** 本会话已授权的额外可写目录（由外层按会话注入并持久化）。 */
    grantedPaths = [];
    /** 本会话已授权的额外可读目录（仅在「读取申请（严格模式）」开启时生效）。 */
    readGrantedPaths = [];
    /** 从父会话继承来的可写 / 可读目录：白名单已并入上面两个字段，这里只用于提示词里说明来源。 */
    inheritedGrantedPaths = [];
    inheritedReadPaths = [];
    broker = null;
    /** 选项卡片代理：null 表示当前没有界面可展示选项（ask_user 会明确告知模型改用正文提问） */
    choiceBroker = null;
    /** 插件注册表：null 表示插件系统未接线（此时插件工具一律不存在）。 */
    plugins = null;
    /**
     * 插件调用审计代理：每次插件执行前都要经过它拿到用户确认。
     * 没有它（例如没有界面连接）时插件一律拒绝执行——审计不可绕过。
     */
    pluginAuditor = null;
    /** 会话改名回调：由外层注入（写 SessionStore 并广播），供模型在收尾时给会话命名。 */
    sessionRenamer = null;
    /** 场景切换代理：由外层把「该会话」的场景落盘并广播；null = 当前环境不支持运行时切换。 */
    sceneApplier = null;
    /** 场景解析代理：按会话 id 取生效场景（外层读会话元数据）；null = 回落全局设置。 */
    sceneResolver = null;
    /** 历史检索回调：由外层注入（SessionStore.search），供模型跨会话检索历史对话做对比。 */
    sessionSearcher = null;
    /**
     * 子会话发布代理：由外层创建子会话、异步启动并回传进度；null = 当前环境不支持子会话。
     * 参数是父会话 id（子会话执行器里不允许再发布，故不会用到）。
     */
    subSessionSpawner = null;
    /** 子会话进度查询代理：按父会话 id 取各子会话的当前状态。 */
    subSessionLister = null;
    /** 后台命令任务（background / wait_ms 转后台），键为 exec-N。 */
    jobs = new Map();
    jobSeq = 0;
    /** 改动前备份（目录由工作空间解析，故不占用构造参数；多会话共享同一份仓库）。 */
    get backupsStore() {
        return this.shared.backups;
    }
    set backupsStore(v) {
        this.shared.backups = v;
    }
    constructor(settings, native, 
    /** 跨会话共享的全局技巧库（脱敏、频次与容量淘汰封装在 GlobalTipsStore 内）。 */
    tips) {
        this.settings = settings;
        this.native = native;
        this.tips = tips;
    }
    /** 改动前备份存储：懒加载，目录跟随当前工作空间设置。 */
    get backups() {
        if (!this.backupsStore)
            this.backupsStore = new ChangedBackupStore(() => this.settings);
        return this.backupsStore;
    }
    /** 备份成功时的统一提示后缀（没有备份则空串）。 */
    backupNote(entry) {
        return entry ? '，原文件已备份为 changed_backup/' + entry.id : '';
    }
    /** 注册目录授权代理；没有 UI 连接时为 null。 */
    setAccessBroker(broker) {
        this.broker = broker;
    }
    /** 注册选项交互代理；没有 UI 连接时为 null。 */
    setChoiceBroker(broker) {
        this.choiceBroker = broker;
    }
    /** 注册会话改名回调；返回最终标题，会话不存在时返回 null。 */
    setSessionRenamer(fn) {
        this.sessionRenamer = fn;
    }
    /** 注册历史检索回调（只读）；供 search_sessions 工具跨会话检索对话。 */
    setSessionSearcher(fn) {
        this.sessionSearcher = fn;
    }
    /** 注册子会话发布代理（外层创建会话 + 异步启动 + 进度回传）。 */
    setSubSessionSpawner(fn) {
        this.subSessionSpawner = fn;
    }
    /** 注册子会话进度查询代理（外层读会话元数据与运行时状态）。 */
    setSubSessionLister(fn) {
        this.subSessionLister = fn;
    }
    /** 覆盖本会话的授权白名单。 */
    setGrants(paths) {
        this.grantedPaths = paths.map((p) => normalizePath(p)).filter((p) => !!p);
    }
    get grants() {
        return [...this.grantedPaths];
    }
    addGrant(target) {
        const p = normalizePath(target);
        if (!p)
            return;
        if (!this.grantedPaths.some((g) => g.toLowerCase() === p.toLowerCase()))
            this.grantedPaths.push(p);
    }
    setReadGrants(paths) {
        this.readGrantedPaths = paths.map((p) => normalizePath(p)).filter((p) => !!p);
    }
    get readGrants() {
        return [...this.readGrantedPaths];
    }
    addReadGrant(target) {
        const p = normalizePath(target);
        if (!p)
            return;
        if (!this.readGrantedPaths.some((g) => g.toLowerCase() === p.toLowerCase()))
            this.readGrantedPaths.push(p);
    }
    /**
     * 子会话：一并下发「从父会话继承来的目录」（白名单由 setGrants/setReadGrants 负责，
     * 这里只用于提示词里说明这些权限的来源，避免模型重复向用户申请）。
     */
    setInheritedGrants(writable, readable) {
        this.inheritedGrantedPaths = writable.map((p) => normalizePath(p)).filter((p) => !!p);
        this.inheritedReadPaths = readable.map((p) => normalizePath(p)).filter((p) => !!p);
    }
    get inheritedGrants() {
        return { writable: [...this.inheritedGrantedPaths], readable: [...this.inheritedReadPaths] };
    }
    /** 写权限判定：工作空间、设置里的永久白名单、本会话已授权目录。 */
    isWritable(target) {
        if (!target)
            return false;
        if (isInsideWorkspace(target, this.settings.workspacePath))
            return true;
        const extra = parsePathList(this.settings.extraWritePaths);
        for (const root of [...extra, ...this.grantedPaths]) {
            if (root && isInsideWorkspace(target, root))
                return true;
        }
        return false;
    }
    /** 读权限判定：严格模式关闭时任意路径可读；开启后限工作空间、永久可读白名单、本会话已授权目录。 */
    isReadable(target) {
        if (!target)
            return false;
        if (!this.settings.strictReadMode)
            return true;
        if (isInsideWorkspace(target, this.settings.workspacePath))
            return true;
        const extra = parsePathList(this.settings.extraReadPaths);
        for (const root of [...extra, ...this.readGrantedPaths]) {
            if (root && isInsideWorkspace(target, root))
                return true;
        }
        return false;
    }
    /** 读取被严格模式拦下时的统一错误文案。 */
    readDenied(target) {
        return err('严格读取模式：' + target + ' 不在工作空间或已授权可读目录内。请先调用 request_read_access 申请（用户确认后本会话有效），或在正文说明需要用户手动放行。');
    }
    /**
     * 绑定当前会话：记录与笔记按会话路径读写，实现隔离。
     * 子会话传 sharedNotes=true（笔记指向父会话、只读）与 subSession=true。
     */
    bindSession(session) {
        this.session = {
            id: session.id,
            title: session.title,
            recordPath: session.recordPath,
            notesPath: session.notesPath,
            sharedNotes: !!session.sharedNotes,
            subSession: !!session.subSession,
        };
    }
    /** 当前执行器服务的会话是否为子会话。 */
    get isSubSession() {
        return this.session.subSession;
    }
    /** 子会话是否对技巧库只读（只有子会话成立）。 */
    get subSessionTools() {
        return this.session.subSession;
    }
    get sessionId() {
        return this.session.id;
    }
    get record() {
        return new WorkRecordService(this.session.recordPath, this.settings.workspacePath, this.settings.recordMaxChars);
    }
    get notes() {
        return new WorkNotesService(this.session.notesPath, this.settings.workspacePath, this.settings.notesMaxChars);
    }
    updateSettings(settings) {
        this.settings = settings;
        this.origin.at = 0;
    }
    get target() {
        return this.targetInfo;
    }
    async selectWindow(pid, titleContains, activate = true) {
        if (!this.native.available)
            return null;
        let win;
        if (pid > 0) {
            const list = await this.native.listWindows();
            win = list.find((w) => Number(w.pid) === pid);
        }
        if (!win && titleContains) {
            const list = await this.native.listWindows();
            win = list.find((w) => (w.title || '').toLowerCase().includes(titleContains.toLowerCase()));
        }
        if (!win)
            return null;
        const target = {
            pid: Number(win.pid),
            hwnd: String(win.hwnd),
            title: win.title,
            processName: win.processName,
            width: Number(win.width),
            height: Number(win.height),
        };
        this.targetInfo = target;
        // activate=false：只选定、不抢前台，供多会话并行时使用
        if (activate)
            await this.native.activate(target.hwnd).catch(() => false);
        const info = await this.native.windowInfo(target.hwnd).catch(() => null);
        if (info) {
            target.width = Number(info.width) || target.width;
            target.height = Number(info.height) || target.height;
            target.title = info.title || target.title;
        }
        return target;
    }
    setTarget(target) {
        this.targetInfo = target;
    }
    clearWindow() {
        this.targetInfo = null;
    }
    runtimeContext(notesLength, sessionId) {
        const s = this.settings;
        const lines = [];
        // 用户昵称（初始化向导填写）：只进运行时上下文，不动静态提示词前缀
        const userName = (this.settings.userName || '').trim();
        if (userName)
            lines.push('- 用户昵称: ' + userName + '（回复时用这个称呼指代用户，自然即可，不必每句重复）');
        lines.push('- 当前会话: ' + (this.session.title || '(未命名)') + '（各会话的工作记录与笔记互相隔离）');
        lines.push('- 工作空间（唯一允许写入的目录）: ' + s.workspacePath);
        lines.push('- 工作记录文件: ' + this.record.recordPath + '（当前 ' + this.record.currentLength +
            ' 字符，上限 ' + formatCharLimit(this.record.limit) + '；超限会被拒绝，先压缩旧内容再整份写入）');
        const notesUsedNow = notesLength ?? this.notes.currentLength;
        const notesCapNotice = notesCapacityNotice(notesUsedNow, this.notes.limit);
        lines.push('- 工作笔记文件: ' + this.notes.notesPath + '（长期知识库，上限 ' + formatCharLimit(this.notes.limit) +
            ' 字符，当前 ' + notesUsedNow + ' 字符）' + (notesCapNotice ? ' ⚠ ' + notesCapNotice.text : ''));
        if (this.session.subSession) {
            lines.push('- 子会话边界：工作记录归你自己（' + this.record.recordPath +
                '）；工作笔记与父会话共享且**只读**（' + this.notes.notesPath +
                '），update_work_notes / append_work_notes 会被拒绝——长期结论写进工作记录，并在正文里说明希望主会话记入笔记的内容。');
            lines.push('- 全局技巧库在子会话里**只读**：global_tips 只能 list 查看、use 记频次，add / remove 会被拒绝。');
            lines.push('- 不要再发布子会话（只允许一层）；需要并行请回报主会话。进度会自动回传主会话，你不用主动汇报。');
        }
        const tipStats = this.tips.stats();
        lines.push(s.globalTipsEnabled
            ? '- 全局技巧库: 已启用（跨会话共享，' + tipStats.count + ' 条 / ' + tipStats.chars + '/' + tipStats.max +
                ' 字符；已附在本请求末尾）'
            : '- 全局技巧库: 用户已在设置中关闭，本次请求不附带（仍可用 global_tips 读写，但内容不会注入提示词）');
        // 工具场景：默认档/关闭时不编造场景提示，只告知可以切换
        const sceneCfg = this.sceneFor(sessionId);
        if (sceneCfg.sceneGuideEnabled && sceneCfg.toolScene !== 'general') {
            const scene = getScene(sceneCfg.toolScene);
            lines.push('- 工具场景: ' + scene.label + '（' + scene.id + '）——本次请求已按该场景注入工具指引，并按场景增强了工具描述。任务性质变了就调用 set_scene 切换，别用本场景的套路硬凑。');
        }
        else {
            lines.push('- 工具场景: 通用（未注入任何场景指引）。若这次任务明显属于程序开发 / 科研 / 对话 / 游戏操作 / PPT 处理 / 网络安全维护，先调用 set_scene 切过去，能拿到该场景的工具链提示。');
        }
        if (!this.session.subSession) {
            const sceneSpec = getScene(sceneCfg.toolScene);
            if (sceneSpec.subSessions) {
                lines.push('- 子会话：本场景可用 spawn_sub_session 派发**并行**子任务（异步返回，不必等待；进度会自动回传）。适合相互独立的部分；发布时把「' +
                    (sceneSpec.subSessionBrief || '统一要求') + '」这类一致性要求写进 prompt。');
            }
            else {
                lines.push('- 子会话：本场景（' + sceneSpec.label + '）不要用 spawn_sub_session——这类任务依赖单线连续的上下文与状态，拆开会让风格与状态走样。');
            }
        }
        if (s.gameSavePath)
            lines.push('- 用户提供的存档路径提示: ' + s.gameSavePath);
        const isAndroid = process.platform === 'android';
        if (isAndroid) {
            if (!this.native.available) {
                lines.push('- 原生控制不可用: ' + this.native.detail);
                lines.push('- 因此 ui_snapshot / screenshot / 点按 / 滑动 / 输入工具都会失败；改用文件、命令、网页与记录工具，并在正文说明受限原因。');
            }
            else {
                lines.push('- 运行平台: Android（手机）。只有一块屏幕，坐标基准是**屏幕像素**（左上 0,0），没有「客户区 / 窗口」概念。');
                const t = this.targetInfo;
                if (t)
                    lines.push('- 当前屏幕像素尺寸: ' + t.width + 'x' + t.height + '（坐标范围 0..' + Math.max(0, t.width - 1) + ', 0..' + Math.max(0, t.height - 1) + '）');
                lines.push('- 看界面 / 找按钮优先用 ui_snapshot：它直接给出控件文字、类型、可点击中心点与 bounds，比截图更准；需要整屏画面用 screenshot。安卓没有本地 OCR，不要调用 ocr。');
                lines.push('- 手机上没有的工具（调了必失败，不要试）：ocr、clipboard_read、clipboard_write，以及任何「主窗口 / 客户区 / PrintWindow / 最小化窗口」语义——手机只有一块屏幕。');
                lines.push('- 启动 App 用 launch_app：target 传包名（com.xxx）或应用名（如 Notesnook）；不确定包名先调 app_list {filter:"关键字"} 拿准确值，别猜。');
                lines.push('- 写入文字的标准打法：ui_snapshot 找到输入框 → mouse_click 点它的中心聚焦 → type_text；中文较长时分段写。type_text 会回报实际通道（set-text / 全选粘贴 / 输入法提交），拿不到提示就按提示做；adb_shell 的 input text 不支持中文，别拿它写中文。');
                lines.push('- 点按用 mouse_click(x,y)；滑动 / 拖动用 mouse_drag；长按用 long_press(x,y,duration_ms)；滚动用 scroll；系统键（back / home / recents）用 key_press。mouse_move 是空操作（手机无悬停）。');
                lines.push('- type_text 在 WebView 富文本（如 Notesnook 的正文层）上只认输入法通道：需先让用户把「ContinuousAgent 输入法」设为当前输入法（App 初始化页「输入法」一行），之后 type_text 会自动走它。返回 ime-commit-unverified 是「已提交但无法自动回读校验」，不是失败——此时等 2~3 秒再 ui_snapshot 回读（写入后可能短暂白屏重排），已出现就绝不要再写第二遍，否则会重复叠字；若 ui_snapshot 连续返回 0 个节点（WebView 重排中，或不向无障碍暴露正文），这同样不代表失败：按 key_press back 退回列表页，从笔记条目的摘要文字确认已落盘，绝不要因此重写。');
                lines.push('- 安卓没有剪贴板工具（剪贴板仅在 Windows 可用）。');
            }
            if (!s.sendScreenshots) {
                lines.push('- 截图图像未随请求发送：需要读文字请用 ui_snapshot（控件树自带文字与坐标）；screenshot 仅返回屏幕尺寸等元信息。');
            }
        }
        else {
            if (!this.native.available) {
                lines.push('- 原生控制不可用: ' + this.native.detail);
                lines.push('- 因此 screenshot / OCR / 鼠标 / 键盘 / 窗口工具都会失败；改用文件、命令、网页与记录工具，并在正文中说明受限原因。');
            }
            else if (this.targetInfo) {
                const t = this.targetInfo;
                lines.push('- 目标窗口: PID=' + t.pid + ' | ' + t.processName + ' | ' + t.title);
                lines.push('- 客户区尺寸: ' + t.width + 'x' + t.height + '（坐标范围 0..' + Math.max(0, t.width - 1) +
                    ', 0..' + Math.max(0, t.height - 1) + '）');
                lines.push('- 鼠标/键盘/OCR 坐标均使用客户区坐标（左上角为 0,0），不需要考虑屏幕位置。');
            }
            else {
                lines.push('- 尚未选择目标窗口。请先调用 list_windows，再用 select_window 选择。');
            }
            if (!s.sendScreenshots) {
                lines.push('- 截图图像未随请求发送（设置「视觉与 OCR」→「把窗口截图发送给模型」为关闭）：请使用 ocr 读取画面文字；screenshot 只返回窗口尺寸等元信息，不要依赖其视觉内容。');
            }
            if (this.native.available) {
                lines.push('- 多会话并行或不想切窗口时用 screenshot_background 观察目标窗口：它只走 PrintWindow，不激活、不改前后台与叠放顺序，被遮挡也能拿到窗口自己的画面；screenshot 在窗口被遮挡时可能抓到上层窗口的画面。');
            }
        }
        lines.push(s.continuousMode
            ? '- 运行模式：持续托管。完成一轮后会自动继续。'
            : '- 运行模式：单轮任务。完成用户本次要求后立即输出最终答复并停止；不要再调用工具、不要自行继续观察。');
        lines.push('- 中断由用户在网页上点击“中断运行”，你不需要也不应该模拟它。');
        const commonTools = isAndroid
            ? '- 通用工具：exec_command（' + (process.platform === 'win32' ? 'PowerShell' : '/bin/sh -lc') + ' 命令；支持 background / wait_ms 后台运行）、exec_output / exec_kill（取后台输出、终止任务）、read_file / list_directory / find_files / search_files（只读）、write_file / edit_file / apply_patch（仅工作空间可写）、web_fetch、process_list、view_image、launch_app、wait（安卓无剪贴板工具）。'
            : '- 通用工具：exec_command（' + (process.platform === 'win32' ? 'PowerShell' : '/bin/sh -lc') + ' 命令；支持 background / wait_ms 后台运行）、exec_output / exec_kill（取后台输出、终止任务）、read_file / list_directory / find_files / search_files（只读）、write_file / edit_file / apply_patch（仅工作空间可写）、web_fetch、clipboard_read / clipboard_write、process_list、view_image、launch_app、wait' + (process.platform === 'win32' ? '、powershell（多行 PowerShell 脚本，免引号转义）、start_program（启动程序并返回 PID）' : '') + '。';
        lines.push(commonTools);
        lines.push(s.allowShell
            ? '- shell 已启用：exec_command 默认在工作空间执行，单条超时 ' + Math.round(s.shellTimeoutMs / 1000) + ' 秒。'
            : '- shell 已禁用：不要调用 exec_command。');
        if (s.allowShell)
            lines.push('- 长命令不要死等：background=true 立即拿回任务 ID 继续做下一件事；或 wait_ms 限时等（到期自动转后台，不中断）。之后用 exec_output {job_id, wait_ms} 取增量输出，exec_kill 终止。');
        if (s.allowShell && process.platform === 'win32') {
            lines.push('- Windows shell 已修的坑：stdout/stderr 按 UTF-8 解码（中文不再乱码）、原生命令退出码会透传（node 的 exit 7 就是 7）、`>` / `>>` 写出的是 UTF-8（**带 BOM**）。需要无 BOM 的文本文件时：在 powershell 工具里用 `Write-Utf8File -Path <文件> -Text <文本>`，或 [IO.File]::WriteAllText(路径, 文本, (New-Object Text.UTF8Encoding($false)))；多行/带引号/中文注释的脚本优先用 powershell 工具，不要用 exec_command 硬转义。powershell 工具若检测到输出乱码（U+FFFD / 编码错位）会自动换方案：先对同一份原始字节改按 UTF-16LE / GBK 重解码，仍乱码再按系统 OEM 控制台编码重跑一次，结果末会写明用了哪个方案。');
        }
        lines.push(s.allowDelete
            ? '- 删除前需用户确认（已勾选）：删除文件/目录只能用 delete_path，每次删除都会弹卡片请用户确认（批准前不会动）。exec_command 里出现删除类写法（Remove-Item / del / rm / Clear-Content / fs.rm 等）会被直接拒绝。'
            : '- 删除前无需确认（未勾选，默认）：delete_path 会直接移入工作空间回收站 .trash，不再逐次询问；删除仍限工作空间或已授权目录内，回收站 7 天内可恢复。exec_command 里出现删除类写法（Remove-Item / del / rm / Clear-Content / fs.rm 等）仍会被直接拒绝。');
        const grants = this.grantedPaths;
        lines.push(grants.length > 0
            ? '- 本会话额外可写目录（用户已授权）: ' + grants.join('、')
            : '- 本会话没有额外可写目录。若确实需要修改工作空间外的文件，先调用 request_write_access 申请一次（用户确认后本会话有效），不要直接尝试写入。');
        if (this.inheritedGrantedPaths.length > 0) {
            lines.push('- 其中继承自父会话的可写目录（父会话已获授权，直接可用，不要再申请）: ' + this.inheritedGrantedPaths.join('、'));
        }
        if (s.strictReadMode) {
            const rg = this.readGrantedPaths;
            lines.push('- 读取申请（严格模式）已开启：读取工作空间外的路径（read_file / list_directory / find_files / search_files / view_image）前先调用 request_read_access 申请，用户确认后本会话有效。本会话已授权可读: ' +
                (rg.length > 0 ? rg.join('、') : '（暂无）') +
                '。注意 exec_command 以当前用户身份执行，本模式不拦截 shell 的读取。');
            if (this.inheritedReadPaths.length > 0) {
                lines.push('- 其中继承自父会话的可读目录（父会话已获授权，直接可用，不要再申请）: ' + this.inheritedReadPaths.join('、'));
            }
        }
        if (s.pluginsEnabled) {
            // 只有开启插件时才多这一段：关闭时提示词与没有插件功能时逐字一致。
            let pluginLine = "";
            try {
                const available = this.plugins ? this.plugins.availableToolCount : 0;
                pluginLine = available > 0
                    ? '- 插件：已启用（' + available + ' 个插件工具，名称以 ' + 'plugin__ 开头）。每个插件工具在被执行前都会弹出审计卡片，展示插件用途并等用户确认；用户拒绝/超时就不要反复重试，改在正文说明。'
                    : '- 插件：已在设置中启用，但插件目录里没有可用插件（缺 plugin.json、缺 purpose、清单错误或未启用）。不要编造插件工具名。';
            }
            catch {
                pluginLine = '- 插件：读取插件清单失败，本次不要调用任何 plugin__ 工具。';
            }
            lines.push(pluginLine);
        }
        if (!s.allowLaunch)
            lines.push('- 启动程序已禁用：不要调用 launch_app。');
        return lines.join('\n') + '\n';
    }
    /** 注册插件注册表（null = 关闭插件系统）。 */
    setPluginRegistry(registry) {
        this.plugins = registry;
    }
    /** 注册插件审计代理（由外层 HTTP/UI 实现“问用户一次”）。 */
    setPluginAuditor(fn) {
        this.pluginAuditor = fn;
    }
    /** 注册场景切换代理（外层按会话落盘并广播）。 */
    setSceneApplier(fn) {
        this.sceneApplier = fn;
    }
    /** 注册场景解析代理（按会话 id 取生效场景）。 */
    setSceneResolver(fn) {
        this.sceneResolver = fn;
    }
    /**
     * 工具清单 = 核心工具 + 插件工具。
     * 插件关闭或出任何异常时都回退成纯核心清单：核心永远不因插件而少一个工具。
     */
    catalog(sessionId) {
        const core = this.enrichForScene(buildToolCatalog(), sessionId);
        try {
            if (!this.settings.pluginsEnabled || !this.plugins)
                return core;
            const extra = this.plugins.toolSpecs();
            return extra.length > 0 ? core.concat(extra) : core;
        }
        catch {
            return core;
        }
    }
    /**
     * 按当前工具场景增强工具描述（在原描述后追加一句场景专用提示）。
     * 默认档（general）或用户关闭场景指引时**原样返回**，保证与没有该功能时逐字一致。
     */
    enrichForScene(tools, sessionId) {
        const s = this.sceneFor(sessionId);
        if (!s.sceneGuideEnabled || s.toolScene === 'general')
            return tools;
        let changed = false;
        const out = tools.map((t) => {
            const base = t.function.description;
            const next = enhanceToolDescription(s.toolScene, t.function.name, base);
            if (next === base)
                return t;
            changed = true;
            return { type: t.type, function: { ...t.function, description: next } };
        });
        return changed ? out : tools;
    }
    /** 当前场景的提示词块（拼在动态 system 消息最前面；关闭或默认档返回空串）。 */
    scenePromptBlock(sessionId) {
        const s = this.sceneFor(sessionId);
        return sceneGuideBlock(s.toolScene, s.sceneGuideEnabled);
    }
    /**
     * 生效场景：会话级优先（由 resolver 读会话元数据），未注入 resolver 或解析失败时回落全局设置。
     * 按 sessionId 解析而不读 this.session：工具执行器是单例，多会话并行时 this.session 只是「最近绑定」的那个。
     */
    sceneFor(sessionId) {
        const base = { toolScene: this.settings.toolScene, sceneGuideEnabled: this.settings.sceneGuideEnabled };
        const id = sessionId || this.session.id;
        if (!this.sceneResolver || !id)
            return base;
        try {
            const r = this.sceneResolver(id);
            if (!isSceneId(r.toolScene))
                return base;
            return { toolScene: r.toolScene, sceneGuideEnabled: !!r.sceneGuideEnabled };
        }
        catch {
            return base;
        }
    }
    async execute(name, argsJson, signal) {
        let args;
        try {
            const parsed = argsJson && argsJson.trim() ? JSON.parse(argsJson) : {};
            args = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
        }
        catch (e) {
            return err('工具参数不是合法 JSON: ' + (e instanceof Error ? e.message : String(e)) + '\n原始内容: ' + argsJson);
        }
        try {
            switch (name) {
                case 'list_windows': return await this.listWindows();
                case 'select_window': return await this.selectWindowTool(args);
                case 'select_game_window': return await this.selectWindowTool(args);
                case 'get_window_info': return await this.getWindowInfo();
                case 'screenshot': return await this.screenshot(args);
                case 'screenshot_background': return await this.screenshotBackground(args);
                case 'mouse_move': return await this.mouseMove(args);
                case 'mouse_click': return await this.mouseClick(args);
                case 'mouse_drag': return await this.mouseDrag(args);
                case 'long_press': return await this.longPress(args);
                case 'scroll': return await this.scroll(args);
                case 'key_press': return await this.keyPress(args);
                case 'key_down': return await this.keyDown(args);
                case 'key_up': return await this.keyUp(args);
                case 'type_text': return await this.typeText(args);
                case 'ocr': return await this.ocr(args, signal);
                case 'ui_snapshot': return await this.uiSnapshot(args);
                case 'adb_shell': return await this.adbShellTool(args);
                case 'app_list': return await this.appList(args);
                case 'read_file': return this.readFile(args);
                case 'list_directory': return this.listDirectory(args);
                case 'find_files': return this.findFiles(args, signal);
                case 'write_file': return this.writeFile(args);
                case 'delete_path': return await this.deletePath(args, signal);
                case 'update_work_record': return this.updateRecord(args);
                case 'read_work_record': return this.readRecord();
                case 'update_work_notes': return this.updateNotes(args);
                case 'append_work_notes': return this.appendNotes(args);
                case 'read_work_notes': return this.readNotes();
                case 'rename_session': return this.renameSessionTool(args);
                case 'search_sessions': return this.searchSessionsTool(args);
                case 'global_tips': return this.globalTipsTool(args);
                case 'spawn_sub_session': return this.spawnSubSessionTool(args);
                case 'sub_session_status': return this.subSessionStatusTool(args);
                case 'set_scene': return this.setSceneTool(args);
                case 'office_doc': return this.officeDocTool(args);
                case 'office_todo': return this.officeTodoTool(args);
                // 兼容旧会话历史里的工具名
                case 'update_game_record': return this.updateRecord(args);
                case 'read_game_record': return this.readRecord();
                case 'update_game_notes': return this.updateNotes(args);
                case 'append_game_notes': return this.appendNotes(args);
                case 'read_game_notes': return this.readNotes();
                case 'get_environment': return await this.getEnvironment();
                case 'wait': return await this.wait(args, signal);
                // ---- OpenClaw 对齐工具 ----
                case 'exec_command': return await this.execCommand(args, signal);
                case 'exec_output': return await this.execOutput(args, signal);
                case 'exec_kill': return this.execKill(args);
                case 'web_fetch': return await this.webFetch(args, signal);
                case 'edit_file': return this.editFile(args);
                case 'apply_patch': return this.applyPatch(args);
                case 'changed_backup': return this.changedBackupTool(args);
                case 'search_files': return this.searchFiles(args, signal);
                case 'clipboard_read': return await this.clipboardRead();
                case 'clipboard_write': return await this.clipboardWrite(args);
                case 'launch_app': return await this.launchApp(args);
                case 'start_program': return await this.startProgram(args, signal);
                case 'powershell': return await this.powershellTool(args, signal);
                case 'process_list': return await this.processList(args);
                case 'view_image': return this.viewImage(args);
                case 'request_write_access': return await this.requestWriteAccess(args, signal);
                case 'request_read_access': return await this.requestReadAccess(args, signal);
                case 'ask_user': return this.askUser(args);
                default: return await this.executePluginTool(name, args, signal);
            }
        }
        catch (e) {
            if (signal.aborted)
                throw e;
            return err(name + ' 执行失败: ' + (e instanceof Error ? e.message : String(e)));
        }
    }
    /**
     * 插件工具的执行入口：审计 -> 执行。
     * 整段包在 try/catch 里，任何异常都只变成一条错误结果，绝不冒泡到 agent 主循环。
     */
    async executePluginTool(name, args, signal) {
        const registry = this.plugins;
        if (!this.settings.pluginsEnabled || !registry)
            return err('未知工具: ' + name);
        const found = registry.find(name);
        if (!found)
            return err('未知工具: ' + name);
        const { plugin, tool } = found;
        const label = plugin.name + ' / ' + tool.localName;
        // 审计不可绕过：没有确认界面就直接拒绝
        if (!this.pluginAuditor) {
            return err('插件「' + label + '」需要用户审计确认后才能执行，但当前没有可用的确认界面，已拒绝执行。');
        }
        const preview = registry.preview(plugin, tool, args);
        if (preview.error)
            return err('插件「' + label + '」参数不合法：' + preview.error);
        let allowed = false;
        try {
            allowed = await this.pluginAuditor({
                pluginId: plugin.id,
                pluginName: plugin.name,
                version: plugin.version,
                purpose: tool.purpose || plugin.purpose,
                tool: tool.localName,
                argsJson: safeJson(args),
                command: preview.command,
                dir: plugin.dir,
            }, signal);
        }
        catch (e) {
            if (signal.aborted)
                throw e;
            return err('插件「' + label + '」审计流程出错，已拒绝执行：' + (e instanceof Error ? e.message : String(e)));
        }
        if (!allowed) {
            return err('用户未批准本次插件调用（插件「' + label + '」，用途：' + (tool.purpose || plugin.purpose) + '），未执行。不要重试，改在正文说明需要用户手动执行。');
        }
        let out;
        try {
            out = await registry.run(plugin, tool, args, signal);
        }
        catch (e) {
            if (signal.aborted)
                throw e;
            return err('插件「' + label + '」执行异常（已隔离，不影响其它功能）：' + (e instanceof Error ? e.message : String(e)));
        }
        if (out.error)
            return err('插件「' + label + '」未能执行：' + out.error);
        const head = [
            '插件「' + plugin.name + (plugin.version ? ' v' + plugin.version : '') + '」工具 ' + tool.localName,
            '用途：' + (tool.purpose || plugin.purpose),
            '命令：' + out.command,
            '退出码：' + out.code + (out.timedOut ? '（已超时，进程树已终止）' : '') + ' · 耗时 ' + out.ms + 'ms',
        ];
        const parts = [head.join('\n')];
        const stdout = (out.stdout || '').replace(/\s+$/, '');
        const stderr = (out.stderr || '').replace(/\s+$/, '');
        if (stdout)
            parts.push('--- stdout ---\n' + stdout);
        if (stderr)
            parts.push('--- stderr ---\n' + stderr);
        if (out.truncated)
            parts.push('（输出超过上限已截断）');
        if (!stdout && !stderr)
            parts.push('（没有输出）');
        const text = parts.join('\n');
        return { text, isError: !out.ok, display: plugin.name + ' · ' + tool.localName };
    }
    requireNative() {
        if (!this.native.available) {
            return '原生控制不可用：' + this.native.detail + '。请改用文件/记录/笔记工具。';
        }
        return null;
    }
    /** 客户区 (0,0) 在屏幕上的位置：原生层换算并缓存 5 秒。 */
    async toScreen(cx, cy) {
        const t = this.targetInfo;
        if (!t)
            return { x: cx, y: cy };
        if (this.origin.hwnd !== t.hwnd || Date.now() - this.origin.at > 5000) {
            try {
                const o = await this.native.request('client-origin', { hwnd: t.hwnd }, 10_000);
                this.origin = { hwnd: t.hwnd, x: Number(o.x) || 0, y: Number(o.y) || 0, at: Date.now() };
            }
            catch {
                this.origin = { hwnd: t.hwnd, x: 0, y: 0, at: Date.now() };
            }
        }
        return { x: this.origin.x + cx, y: this.origin.y + cy };
    }
    async listWindows() {
        const missing = this.requireNative();
        if (missing)
            return err(missing);
        const list = await this.native.listWindows();
        if (list.length === 0)
            return ok('没有找到可见窗口。');
        const lines = ['可见窗口列表（pid | 进程 | 标题 | 客户区）：'];
        for (const w of list) {
            const mark = this.targetInfo && String(w.hwnd) === this.targetInfo.hwnd ? '  ← 当前目标' : '';
            lines.push('- pid=' + w.pid + ' | ' + w.processName + ' | ' + truncate(w.title || '', 90) +
                ' | ' + w.width + 'x' + w.height + (w.isForeground ? ' | 前台' : '') + mark);
        }
        return ok(lines.join('\n'), list.length + ' 个可见窗口');
    }
    async selectWindowTool(args) {
        const missing = this.requireNative();
        if (missing)
            return err(missing);
        const pid = asInt(args.pid, 0);
        const title = asString(args.title_contains);
        const activate = asBool(args.activate, true);
        const target = await this.selectWindow(pid, title, activate);
        if (!target)
            return err('未找到匹配的窗口。请调用 list_windows 查看 pid 与标题。');
        return ok('已选择窗口: PID=' + target.pid + ' | ' + target.processName + ' | ' + target.title +
            '\n客户区 ' + target.width + 'x' + target.height +
            (activate ? '，已尝试置于前台。' : '，未激活窗口（保持原前后台，适合多会话并行）。'), 'PID ' + target.pid + ' · ' + target.processName);
    }
    async getWindowInfo() {
        const missing = this.requireNative();
        if (missing)
            return err(missing);
        if (!this.targetInfo)
            return err('尚未选择有效窗口。');
        const info = await this.native.windowInfo(this.targetInfo.hwnd);
        this.targetInfo.width = Number(info.width) || this.targetInfo.width;
        this.targetInfo.height = Number(info.height) || this.targetInfo.height;
        return ok('PID=' + info.pid + '\n进程=' + info.processName + '\n标题=' + info.title +
            '\n客户区=' + info.width + 'x' + info.height +
            '\n是否前台=' + (info.isForeground ? '是' : '否') +
            '\n当前坐标基准=客户区左上角 (0,0)');
    }
    async screenshot(args) {
        const missing = this.requireNative();
        if (missing)
            return err(missing);
        const t = this.targetInfo;
        if (!t)
            return err('尚未选择窗口，无法截图。请先 list_windows + select_window。');
        const maxW = Math.min(1280, Math.max(320, asInt(args.max_width, this.settings.maxScreenshotWidth)));
        const shot = await this.native.capture(t.hwnd, maxW, 'jpeg');
        if (!shot.buffer.length)
            return err('截图失败（窗口可能最小化或不支持捕获）。');
        this.targetInfo = { ...t, width: shot.clientWidth || t.width, height: shot.clientHeight || t.height };
        const text = '截图已捕获。窗口客户区 ' + this.targetInfo.width + 'x' + this.targetInfo.height +
            '，图像 ' + shot.width + 'x' + shot.height +
            '。 操作坐标请使用客户区坐标 0..' + (this.targetInfo.width - 1) + ' / 0..' + (this.targetInfo.height - 1) +
            '，截图为缩放观察用。';
        if (!this.settings.sendScreenshots) {
            return ok(text + '\n（设置「视觉与 OCR」里已关闭「把窗口截图发送给模型」：本次只返回文字与坐标，'
                + '模型看不到画面。要看画面请打开该开关，或改用 ocr 读取画面文字。）', '截图（未发送）');
        }
        const b64 = shot.buffer.toString('base64');
        return { text, images: [b64], isError: false, display: '截图（JPEG ' + shot.width + 'x' + shot.height + '）' };
    }
    /**
     * 后台截图：只走 PrintWindow 抽目标窗口自身画面，不激活窗口、不改前后台与 z 序。
     * 多会话并行时的安全观察手段；被遮挡的窗口也能拿到它自己的内容。
     */
    async screenshotBackground(args) {
        const missing = this.requireNative();
        if (missing)
            return err(missing);
        // 目标：显式 hwnd/pid/title 优先（只读解析，不 activate、不改 targetInfo）
        const hwndArg = asString(args.hwnd);
        const pid = asInt(args.pid, 0);
        const title = asString(args.title_contains);
        let hwnd = hwndArg && /^\d+$/.test(hwndArg.trim()) ? hwndArg.trim() : '';
        let label = '';
        if (!hwnd && (pid > 0 || title)) {
            const list = await this.native.listWindows();
            const win = pid > 0
                ? list.find((w) => Number(w.pid) === pid)
                : list.find((w) => (w.title || '').toLowerCase().includes(String(title).toLowerCase()));
            if (!win)
                return err('未找到匹配的窗口。请调用 list_windows 查看 pid、hwnd 与标题。');
            hwnd = String(win.hwnd);
            label = 'PID=' + win.pid + ' | ' + win.processName + ' | ' + win.title + '\n';
        }
        if (!hwnd) {
            const t = this.targetInfo;
            if (!t)
                return err('尚未选择窗口。请先 list_windows + select_window，或用 pid / hwnd / title_contains 直接指定。');
            hwnd = t.hwnd;
            label = 'PID=' + t.pid + ' | ' + t.processName + ' | ' + t.title + '\n';
        }
        const maxW = Math.min(1280, Math.max(320, asInt(args.max_width, this.settings.maxScreenshotWidth)));
        const shot = await this.native.captureBackground(hwnd, maxW, 'jpeg');
        if (!shot.buffer.length)
            return err('后台截图失败：没有拿到图像数据。');
        if (shot.blank) {
            return err('后台截图疑似纯色空白：目标窗口可能已最小化或该程序不支持后台渲染（PrintWindow）。\n' +
                '可先用 get_window_info 确认状态；确实需要画面时改用 screenshot（会激活窗口，可能影响其它会话）。');
        }
        const text = '后台截图完成（PrintWindow：未激活窗口、未改变前后台与叠放顺序）。\n' + label +
            '客户区 ' + (shot.clientWidth || 0) + 'x' + (shot.clientHeight || 0) +
            '，图像 ' + shot.width + 'x' + shot.height + '\n' +
            '状态: 前台=' + (shot.isForeground ? '是' : '否') +
            ' · 被遮挡=' + (shot.occluded ? '是' : '否') +
            ' · 最小化=' + (shot.minimized ? '是' : '否') + '\n' +
            '坐标基准仍是该窗口客户区左上角 (0,0)；截图仅用于观察。';
        if (!this.settings.sendScreenshots) {
            return ok(text + '\n（设置「视觉与 OCR」里已关闭「把窗口截图发送给模型」：本次只返回文字与状态，'
                + '模型看不到画面。要看画面请打开该开关，或改用 ocr 读取画面文字。）', '后台截图（未发送）');
        }
        return { text, images: [shot.buffer.toString('base64')], isError: false, display: '后台截图（JPEG ' + shot.width + 'x' + shot.height + '）' };
    }
    async mouseMove(args) {
        const missing = this.requireNative();
        if (missing)
            return err(missing);
        const x = asInt(args.x, 0), y = asInt(args.y, 0);
        const p = await this.toScreen(x, y);
        await this.native.request('mouse-move', { x: p.x, y: p.y }, 15_000);
        return ok('鼠标已移动到客户区 (' + x + ', ' + y + ')。');
    }
    async mouseClick(args) {
        const missing = this.requireNative();
        if (missing)
            return err(missing);
        const hasXY = args.x !== undefined && args.y !== undefined;
        const button = (asString(args.button) || 'left').toLowerCase();
        const count = Math.min(3, Math.max(1, asInt(args.count, 1)));
        const hold = Math.min(3000, Math.max(10, asInt(args.hold_ms, 45)));
        if (hasXY) {
            const x = asInt(args.x, 0), y = asInt(args.y, 0);
            const p = await this.toScreen(x, y);
            await this.native.request('mouse-click', { x: p.x, y: p.y, button, count, holdMs: hold }, 30_000);
            return ok('已在客户区 (' + x + ',' + y + ') 执行 ' + button + ' 点击 x' + count + '。');
        }
        await this.native.request('mouse-click', { button, count, holdMs: hold }, 30_000);
        return ok('已在当前鼠标位置执行 ' + button + ' 点击 x' + count + '。');
    }
    async mouseDrag(args) {
        const missing = this.requireNative();
        if (missing)
            return err(missing);
        const x1 = asInt(args.x1, 0), y1 = asInt(args.y1, 0);
        const x2 = asInt(args.x2, 0), y2 = asInt(args.y2, 0);
        const button = (asString(args.button) || 'left').toLowerCase();
        const steps = Math.min(120, Math.max(4, asInt(args.steps, 24)));
        const p1 = await this.toScreen(x1, y1);
        const p2 = await this.toScreen(x2, y2);
        await this.native.request('mouse-drag', { x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y, button, steps }, 60_000);
        return ok('已从客户区 (' + x1 + ',' + y1 + ') 拖拽到 (' + x2 + ',' + y2 + ')。');
    }
    /** 长按：安卓走桥的 /longpress（ACTION_LONG_CLICK 优先、手势兜底），桌面复用 mouse-click + holdMs。 */
    async longPress(args) {
        const missing = this.requireNative();
        if (missing)
            return err(missing);
        const x = asInt(args.x, 0), y = asInt(args.y, 0);
        const duration = Math.min(5000, Math.max(400, asInt(args.duration_ms, 800)));
        const p = await this.toScreen(x, y);
        if (process.platform === 'android') {
            const r = await this.native.request('long-press', { x: p.x, y: p.y, durationMs: duration }, 30_000);
            if (!r || !r.ok) {
                return err('长按未生效：(' + x + ',' + y + ') 处没有可长按的控件，手势也未完成' +
                    (r && r.mode ? '（mode=' + r.mode + '）' : '') + '。先用 ui_snapshot 确认坐标，或改用 mouse_click / mouse_drag。');
            }
            return ok('已在屏幕 (' + x + ',' + y + ') 长按 ' + duration + 'ms（方式：' + (r.mode || 'unknown') + '）。');
        }
        await this.native.request('mouse-click', { x: p.x, y: p.y, button: 'left', count: 1, holdMs: duration }, 30_000);
        return ok('已在客户区 (' + x + ',' + y + ') 长按 ' + duration + 'ms。');
    }
    async scroll(args) {
        const missing = this.requireNative();
        if (missing)
            return err(missing);
        if (args.x !== undefined && args.y !== undefined) {
            const p = await this.toScreen(asInt(args.x, 0), asInt(args.y, 0));
            await this.native.request('mouse-move', { x: p.x, y: p.y }, 15_000);
        }
        const delta = Math.min(30, Math.max(-30, asInt(args.delta, 3)));
        const horizontal = asBool(args.horizontal, false);
        await this.native.request('scroll', { delta, horizontal }, 20_000);
        return ok('已滚动 ' + (delta > 0 ? '上/右' : '下/左') + ' ' + Math.abs(delta) + ' 格。');
    }
    async keyPress(args) {
        const missing = this.requireNative();
        if (missing)
            return err(missing);
        const keys = asString(args.keys) || '';
        if (!keys.trim())
            return err('缺少 keys，例如 "ctrl+shift+a" 或 "enter"。');
        const hold = Math.min(10_000, Math.max(0, asInt(args.hold_ms, 0)));
        await this.native.request('keys', { action: 'press', keys, holdMs: hold }, 30_000);
        return ok(hold > 0 ? '已按住 ' + keys + ' ' + hold + 'ms 后释放。' : '已发送按键: ' + keys);
    }
    async keyDown(args) {
        const missing = this.requireNative();
        if (missing)
            return err(missing);
        const keys = asString(args.keys) || '';
        if (!keys.trim())
            return err('缺少 keys。');
        await this.native.request('keys', { action: 'down', keys }, 15_000);
        return ok('已按下并保持: ' + keys + '（记得稍后调用 key_up 释放）。');
    }
    async keyUp(args) {
        const missing = this.requireNative();
        if (missing)
            return err(missing);
        const keys = asString(args.keys) || '';
        if (!keys.trim())
            return err('缺少 keys。');
        await this.native.request('keys', { action: 'up', keys }, 15_000);
        return ok('已释放: ' + keys);
    }
    async typeText(args) {
        const missing = this.requireNative();
        if (missing)
            return err(missing);
        let text = asString(args.text) || '';
        if (!text.length)
            return err('text 为空。');
        if (text.length > 4000)
            text = text.slice(0, 4000);
        const interval = Math.min(250, Math.max(0, asInt(args.interval_ms, 0)));
        if (process.platform === 'android') {
            // 手机端：/text 内部已带「无障碍三级 + 输入法」兵底，但无障碍没开时连桥都进不去，
            // 所以失败后（或桥直接拒）再单走一次纯输入法通道，并把真实原因回给模型。
            const bridge = this.native;
            if (typeof bridge.typeText === 'function') {
                let r = await bridge.typeText(text);
                if (!r.ok && typeof bridge.imeCommit === 'function') {
                    const again = await bridge.imeCommit(text).catch(() => null);
                    if (again && again.ok)
                        return ok('已输入 ' + text.length + ' 个字符（通道：输入法提交）。写入后 WebView 富文本可能短暂白屏重排，请等 2~3 秒用 ui_snapshot 回读确认；若 ui_snapshot 返回 0 个节点（重排中）不代表失败，可按 back 回列表页用条目摘要确认，不要重复写入。');
                    if (again && again.hint)
                        r = { ...r, hint: again.hint, mode: again.mode || r.mode };
                }
                if (r.ok) {
                    // unverified 只代表「提交后无法自动回读校验」，内容其实已经提交进输入框；
                    // 若照字面回「已输入」而不加说明，模型会误判失败并重复写入（实测踩过）。
                    const mode = r.mode || '无障碍';
                    const note = /unverified/.test(mode)
                        ? '。通道是输入法提交，本次无法自动回读校验：WebView 富文本（如 Notesnook 正文）写入后会短暂白屏重排，请等 2~3 秒再用 ui_snapshot 回读确认，确认已出现就不要再写一遍；若 ui_snapshot 返回 0 个节点（重排中）不代表失败，按 back 回列表页用条目摘要确认'
                        : '';
                    return ok('已输入 ' + text.length + ' 个字符（通道：' + mode + '）' + note + '。');
                }
                let hint = r.hint || '';
                if (!hint) {
                    const st = typeof bridge.imeStatus === 'function'
                        ? await bridge.imeStatus().catch(() => null)
                        : null;
                    hint = st && !st.current
                        ? '需要先把「ContinuousAgent 输入法」设为当前输入法：手机「设置 → 其他设置 → 键盘与输入法」（或 App 初始化页的「输入法」一行），然后 mouse_click 点一下输入框再重试。'
                        : '先 mouse_click 点一下目标输入框让它拿到焦点，再重试。';
                }
                return err('写入失败（' + (r.mode || 'unknown') + '）：' + hint);
            }
        }
        await this.native.request('type', { text, intervalMs: interval }, 120_000);
        return ok('已输入 ' + text.length + ' 个字符。');
    }
    /**
     * Android 专属：真正的 adb 通道。
     *
     * App 自己的 uid 既没有 INJECT_EVENTS 也没有 READ_FRAME_BUFFER，
     * `input` / `screencap` 这类命令只有 adb shell 身份才跑得起来；
     * 通道不通时把原因原文丢给模型，避免它反复重试。
     */
    async adbShellTool(args) {
        if (process.platform !== 'android') {
            return err('adb_shell 只在安卓端可用；桌面上直接用 exec_command。');
        }
        const missing = this.requireNative();
        if (missing)
            return err(missing);
        const command = asString(args.command) || '';
        if (!command.trim())
            return err('command 为空。');
        const timeout = Math.min(120_000, Math.max(1000, asInt(args.timeout_ms, 15_000)));
        const bridge = this.native;
        if (typeof bridge.adbShell !== 'function') {
            return err('当前构建没有 adb 通道（原生桥不支持 /adb/shell），请更新 App。');
        }
        try {
            const out = await bridge.adbShell(command, timeout);
            const text = out.trim();
            return ok(text.length ? text : '（命令成功，无输出）');
        }
        catch (e) {
            return err('adb 通道执行失败：' + (e instanceof Error ? e.message : String(e)));
        }
    }
    /**
     * Android 专属：无障碍控件树。它是手机上「看界面」的一等公民——
     * 文字与坐标都是系统给的（不是 OCR 猜的），还能直接给出可点击中心点。
     */
    async uiSnapshot(args) {
        const max = Math.min(400, Math.max(20, asInt(args.max_nodes, 200)));
        const onlyClickable = asBool(args.only_clickable, false);
        let snap;
        try {
            snap = await this.native.uiSnapshot(max);
        }
        catch (e) {
            return err(e instanceof Error ? e.message : String(e));
        }
        const shortCls = (v) => {
            const s = String(v || '');
            if (!s)
                return 'View';
            const tail = s.split('.').pop() || s;
            return tail.replace(/\$.*$/, '') || tail;
        };
        const shortId = (v) => {
            const s = String(v || '');
            const tail = s.split('/').pop() || s;
            return tail.replace(/^.*:/, '');
        };
        const nodes = (snap.nodes || []).filter((n) => {
            if (onlyClickable && !n.clickable)
                return false;
            return !!(n.text || n.desc || n.id || n.clickable || n.editable || n.scrollable);
        });
        if (nodes.length === 0) {
            return ok('控件树里没有可用节点：可能无障碍服务未开启，或当前界面是自绘视图（Flutter / 游戏 / WebView 画布）。\n'
                + '这类界面拿不到控件，请改用 screenshot 让模型直接看画面，再按屏幕像素点击。', '控件树为空');
        }
        const shown = nodes.slice(0, max);
        const lines = [];
        lines.push('界面控件树（包 ' + (snap.package || '?') + '，原始 ' + snap.nodeCount + ' 个节点，下面列 ' + shown.length + ' 个'
            + (snap.truncated || nodes.length > shown.length ? '（已省略）' : '') + '）：');
        for (let i = 0; i < shown.length; i++) {
            const n = shown[i];
            const b = Array.isArray(n.bounds) && n.bounds.length === 4 ? n.bounds : [0, 0, 0, 0];
            const x1 = Math.round(Number(b[0]) || 0), y1 = Math.round(Number(b[1]) || 0);
            const x2 = Math.round(Number(b[2]) || 0), y2 = Math.round(Number(b[3]) || 0);
            const cx = Math.round((x1 + x2) / 2), cy = Math.round((y1 + y2) / 2);
            const flags = [];
            if (n.clickable)
                flags.push('可点');
            if (n.editable)
                flags.push('可输入');
            if (n.scrollable)
                flags.push('可滚动');
            if (n.checked)
                flags.push('已勾选');
            if (n.enabled === false)
                flags.push('禁用');
            const label = (n.text || n.desc || '').replace(/\s+/g, ' ').trim();
            const rid = n.id ? shortId(n.id) : '';
            lines.push('#' + (i + 1) + ' ' + shortCls(n.cls) + (rid ? '#' + rid : '') +
                (flags.length ? ' [' + flags.join('/') + ']' : '') +
                ' 中心(' + cx + ',' + cy + ') 区域' + (x2 - x1) + 'x' + (y2 - y1) +
                (label ? ' 「' + truncate(label, 60) + '」' : ''));
        }
        lines.push('坐标是屏幕像素：点某个控件就 mouse_click(x=中心X, y=中心Y)；长按传 hold_ms≥600；滑动用 mouse_drag。');
        return ok(lines.join('\n'), '控件树 ' + snap.nodeCount + ' 个节点');
    }
    async ocr(args, signal) {
        const missing = this.requireNative();
        if (missing)
            return err(missing);
        const t = this.targetInfo;
        if (!t)
            return err('尚未选择窗口，无法 OCR。请先 list_windows + select_window。');
        // OCR 用更高的分辨率提升识别率
        const shot = await this.native.capture(t.hwnd, 2400, 'png');
        if (!shot.buffer.length)
            return err('OCR 截图失败。');
        if (signal.aborted)
            throw new Error('已中断');
        const clientW = shot.clientWidth || t.width;
        const clientH = shot.clientHeight || t.height;
        const sx = clientW > 0 ? shot.width / clientW : 1;
        const sy = clientH > 0 ? shot.height / clientH : 1;
        const rx = asInt(args.x, 0), ry = asInt(args.y, 0);
        const rw = asInt(args.width, 0), rh = asInt(args.height, 0);
        const hasRegion = rw > 0 && rh > 0;
        const tmp = await this.native.saveTemp(shot.buffer, '.png');
        let result;
        try {
            result = await this.native.ocr(tmp, asString(args.language) || this.settings.ocrLanguage);
        }
        finally {
            await this.native.removeTemp(tmp);
        }
        let lines = Array.isArray(result.lines) ? result.lines : [];
        if (hasRegion) {
            lines = lines.filter((l) => {
                const cx = l.x + l.width / 2;
                const cy = l.y + l.height / 2;
                return cx >= rx * sx && cx <= (rx + rw) * sx && cy >= ry * sy && cy <= (ry + rh) * sy;
            });
        }
        if (lines.length === 0)
            return ok('OCR 未识别到文字。');
        const out = ['OCR 结果（' + (result.engine || 'Windows.Media.Ocr') + '，' + lines.length +
                ' 行）。坐标已换算为客户区坐标：'];
        for (const line of lines) {
            const x = Math.round(line.x / (sx || 1));
            const y = Math.round(line.y / (sy || 1));
            const w = Math.round(line.width / (sx || 1));
            const h = Math.round(line.height / (sy || 1));
            out.push('[' + x + ',' + y + ' ' + w + 'x' + h + '] ' + line.text);
        }
        return ok(out.join('\n'), 'OCR ' + lines.length + ' 行');
    }
    readFile(args) {
        const p = normalizePath(asString(args.path) || '');
        if (!p)
            return err('缺少 path。');
        if (!this.isReadable(p))
            return this.readDenied(p);
        if (!fs.existsSync(p))
            return err('文件不存在: ' + p);
        const stat = fs.statSync(p);
        if (stat.isDirectory())
            return err('这是一个目录，请用 list_directory: ' + p);
        const asBase64 = asBool(args.as_base64, false);
        const max = Math.min(READ_FILE_MAX_BYTES, Math.max(1024, asInt(args.max_bytes, 262144)));
        // offset：从第 N 字节开始读（默认 0），配合 max_bytes 分段读大文件；不传时行为与旧版逐字一致
        const offset = Math.min(Math.max(0, asInt(args.offset, 0)), Math.max(0, stat.size));
        // 超限时不再直接失败：先按窗口读一段，文本再裁到安全边界（UTF-8 字符完整 + 尽量行首），
        // 并在末尾给「剩余字节 + 续读 offset」。一次调用就能拿到可用内容，下一次照提示即可读完。
        let buf;
        try {
            const fd = fs.openSync(p, 'r');
            try {
                const len = Math.max(0, Math.min(stat.size - offset, max));
                buf = Buffer.alloc(len);
                if (len > 0)
                    fs.readSync(fd, buf, 0, len, offset);
            }
            finally {
                fs.closeSync(fd);
            }
        }
        catch (e) {
            // 大文件更常见的失败是「被占用 / 权限不足 / 网络盘断开」：给出可执行替代方案，避免同参数死重试
            const code = e && typeof e === 'object' && 'code' in e ? String(e.code || '') : '';
            const hint = code === 'EBUSY' || code === 'EPERM' || code === 'EACCES'
                ? '；文件可能被其它进程占用或权限不足，可用 exec_command 复制副本后再读，或用 search_files 直接检索片段。'
                : code === 'EISDIR' ? '；目标不是普通文件。' : '；可换 offset/max_bytes 重试，或先用 list_directory 确认路径。';
            return err('读取失败：' + (e instanceof Error ? e.message : String(e)) + hint);
        }
        const binary = asBase64 || looksBinary(buf);
        if (!binary) {
            // 文本：截断点先退到 UTF-8 字符边界，再尽量退到行首（回退量有上限，且至少保留一半内容）
            const charEnd = safeTextEnd(buf);
            let stop = charEnd;
            if (charEnd > 0 && offset + charEnd < stat.size) {
                const nl = buf.lastIndexOf(0x0a, charEnd - 1);
                if (nl >= 0 && charEnd - (nl + 1) <= READ_LINE_ALIGN_SLACK && nl + 1 >= Math.floor(charEnd / 2))
                    stop = nl + 1;
            }
            if (stop > 0 && stop < buf.length)
                buf = buf.subarray(0, stop);
        }
        const nextOffset = offset + buf.length;
        const remain = Math.max(0, stat.size - nextOffset);
        const truncated = remain > 0;
        if (binary) {
            const tail = truncated
                ? '\n\n[已截断] 本次读取 offset ' + offset + ' 起的 ' + buf.length + ' 字节，还剩 ' + remain +
                    ' 字节。续读请再调用 read_file 并传 offset=' + nextOffset + '（或提高 max_bytes，上限 ' + READ_FILE_MAX_BYTES + '）。'
                : '';
            return ok('文件 ' + p + '（' + stat.size + ' 字节，已返回 Base64，截断到 ' + buf.length + ' 字节）:\n' +
                buf.toString('base64') + tail, path.basename(p) + ' · Base64' + (truncated ? ' · 剩余 ' + remain + ' 字节' : ''));
        }
        const rangeNote = offset > 0 ? '，从第 ' + offset + ' 字节起，本次返回 ' + buf.length + ' 字节' : '';
        // 本页最后一行被劈开时提醒一句，模型下次就不会把半行当完整行
        const brokenLine = truncated && buf.length > 0 && buf[buf.length - 1] !== 0x0a;
        const tail = truncated
            ? '\n\n[已截断] 本次返回第 ' + offset + '–' + nextOffset + ' 字节（文件共 ' + stat.size + ' 字节），还剩 ' + remain +
                ' 字节。继续读请再调用 read_file 并传 offset=' + nextOffset + ' 与相同的 path' +
                (brokenLine ? '；本页最后一行可能不完整，续读会从该行剩余部分开始。' : '。')
            : (!truncated && buf.length === 0 && offset > 0
                ? '\n\n[已到末尾] offset=' + offset + ' 已到或已越过文件末尾（共 ' + stat.size + ' 字节），本次没有内容可读；从头读请传 offset=0。'
                : '');
        const detailBytes = truncated ? buf.length + '/' + stat.size : (offset > 0 ? buf.length : stat.size);
        return ok('文件 ' + p + '（' + stat.size + ' 字节' + rangeNote + '）:\n' + buf.toString('utf8') + tail, path.basename(p) + ' · ' + detailBytes + ' 字节');
    }
    listDirectory(args) {
        const p = normalizePath(asString(args.path) || this.settings.workspacePath);
        if (!this.isReadable(p))
            return this.readDenied(p);
        if (!fs.existsSync(p))
            return err('目录不存在: ' + p);
        const pattern = asString(args.pattern) || '*';
        const matcher = simpleGlob(pattern);
        const lines = ['目录 ' + p + '（pattern=' + pattern + '）：'];
        let count = 0;
        for (const d of fs.readdirSync(p, { withFileTypes: true })) {
            if (d.isDirectory()) {
                lines.push('[DIR] ' + d.name);
                count++;
                if (count >= 200)
                    break;
            }
        }
        let files = 0;
        for (const d of fs.readdirSync(p, { withFileTypes: true })) {
            if (!d.isFile())
                continue;
            if (!matcher(d.name))
                continue;
            const full = path.join(p, d.name);
            let size = 0;
            try {
                size = fs.statSync(full).size;
            }
            catch { /* ignore */ }
            lines.push('[FILE] ' + d.name + '  ' + size + ' B');
            files++;
            if (files >= 400)
                break;
        }
        return ok(lines.join('\n'), '目录列表');
    }
    findFiles(args, signal) {
        const root = normalizePath(asString(args.root) || this.settings.workspacePath);
        if (!this.isReadable(root))
            return this.readDenied(root);
        if (!fs.existsSync(root))
            return err('目录不存在: ' + root);
        const pattern = asString(args.pattern) || '*';
        const matcher = simpleGlob(pattern);
        const max = Math.min(300, Math.max(1, asInt(args.max_results, 60)));
        const results = [];
        const queue = [{ dir: root, depth: 0 }];
        const skip = new Set(['$Recycle.Bin', 'System Volume Information', 'Windows', 'node_modules', '.git']);
        while (queue.length > 0 && results.length < max) {
            if (signal.aborted)
                throw new Error('已中断');
            const { dir, depth } = queue.shift();
            if (depth > 6)
                continue;
            let entries;
            try {
                entries = fs.readdirSync(dir, { withFileTypes: true });
            }
            catch {
                continue;
            }
            for (const e of entries) {
                if (results.length >= max)
                    break;
                const full = path.join(dir, e.name);
                if (e.isFile() && matcher(e.name))
                    results.push(full);
                if (e.isDirectory() && !skip.has(e.name))
                    queue.push({ dir: full, depth: depth + 1 });
            }
        }
        return ok(results.length === 0 ? '未找到匹配文件。' : '找到以下文件：\n' + results.join('\n'), '找到 ' + results.length + ' 个文件');
    }
    writeFile(args) {
        const p = normalizePath(asString(args.path) || '');
        const content = asString(args.content) ?? '';
        if (!p)
            return err('缺少 path。');
        if (!this.isWritable(p)) {
            return err('拒绝写入：目标不在工作空间或已授权目录内。可写范围：' + this.settings.workspacePath +
                (this.grantedPaths.length > 0 ? '、' + this.grantedPaths.join('、') : '') +
                '。如确需写入其他目录，请先调用 request_write_access 申请。');
        }
        if (content.length > 2_000_000)
            return err('内容超过 2MB，拒绝写入。');
        ensureDir(path.dirname(p));
        // 覆盖已有文件前先备份原内容；新建文件没有旧内容可备份
        let backupNote = '';
        if (fs.existsSync(p)) {
            try {
                backupNote = this.backupNote(this.backups.snapshot(p, fs.readFileSync(p, 'utf8'), 'write_file', this.session.id));
            }
            catch {
                /* 读不到旧内容就跳过备份，不阻断写入 */
            }
        }
        fs.writeFileSync(p, content, 'utf8');
        return ok('已写入 ' + p + '（' + content.length + ' 字符）' + backupNote + '。', '写入 ' + path.basename(p));
    }
    /**
     * 删除工作空间内的文件/目录（移入工作空间 .trash 回收站）。
     * 闸门一：路径可写、不是工作空间根目录、目标存在，任一不满足都不删。
     * 闸门二：设置 allowDelete = true 表示「删除前需用户确认」，此时必须经用户批准才删，
     * 没有确认通道时宁可报错；默认（false）表示不需要确认，直接移入回收站。
     */
    async deletePath(args, signal) {
        const p = normalizePath(asString(args.path) || '');
        if (!p)
            return err('缺少 path。');
        if (!this.isWritable(p))
            return err('拒绝删除：目标不在工作空间或已授权目录内。确需删除时先调用 request_write_access 申请。');
        const ws = path.resolve(this.settings.workspacePath);
        if (path.resolve(p).toLowerCase() === ws.toLowerCase())
            return err('拒绝删除工作空间根目录。');
        if (!fs.existsSync(p))
            return err('目标不存在。');
        // 勾选了「删除前需用户确认」：必须经用户批准才删，没有确认通道时宁可报错。
        if (this.settings.allowDelete) {
            if (!this.broker) {
                return err('删除需要用户在界面上确认（设置里已勾选「删除前需用户确认」），但当前没有可用的确认通道（页面未连接）。请让用户打开界面后重试，或取消勾选「删除前需用户确认」。');
            }
            let isDir = false;
            try {
                isDir = fs.statSync(p).isDirectory();
            }
            catch {
                isDir = false;
            }
            const reason = (isDir ? '目录' : '文件') + '将被移入工作空间回收站（.trash），7 天内可恢复。';
            const granted = await this.broker.ask(p, reason, 'delete', signal);
            if (!granted) {
                return err('用户未批准删除：' + p + '。不要反复重试，也不要用 exec_command 绕过；如确需删除，请在正文里说明用途并等用户授权。');
            }
        }
        const trash = path.join(ws, '.trash');
        ensureDir(trash);
        const name = path.basename(p.replace(/[\\/]+$/, ''));
        const dest = path.join(trash, stamp() + '_' + name);
        try {
            fs.renameSync(p, dest);
        }
        catch (e) {
            return err('删除失败：' + (e instanceof Error ? e.message : String(e)));
        }
        return ok('已移入工作空间回收站: ' + dest + '（可在 7 天内恢复）', '移至回收站 ' + name);
    }
    updateRecord(args) {
        const content = asString(args.content) ?? '';
        if (!content.trim())
            return err('content 为空。请提供完整的 Markdown 内容（整份替换）。');
        this.record.replace(content);
        return ok('工作记录已整份更新（' + this.record.currentLength + ' 字符，上限 ' + formatCharLimit(this.record.limit) + '），旧内容已被完全替换。', '工作记录已更新');
    }
    readRecord() {
        return ok('当前工作记录：\n' + this.record.read(), '读取工作记录');
    }
    updateNotes(args) {
        if (this.session.sharedNotes) {
            return err('子会话不能修改工作笔记：它与父会话共享且只读。请把长期结论写进自己的工作记录（update_work_record），或写进正文回报主会话，由主会话汇总入库。');
        }
        const content = asString(args.content) ?? '';
        if (!content.trim())
            return err('content 为空。请提供完整的 Markdown 笔记（整份替换）。');
        try {
            this.notes.replace(content);
            const len = this.notes.currentLength;
            const notice = notesCapacityNotice(len, this.notes.limit);
            return ok('工作笔记已整份更新（' + len + '/' + formatCharLimit(this.notes.limit) +
                ' 字符），旧内容已被完全替换。' + (notice ? '\n⚠ ' + notice.text : ''), '工作笔记已更新');
        }
        catch (e) {
            return err(e instanceof Error ? e.message : String(e));
        }
    }
    appendNotes(args) {
        if (this.session.sharedNotes) {
            return err('子会话不能追加工作笔记：它与父会话共享且只读。请把新知识写进自己的工作记录（update_work_record），并在正文里说明希望主会话记入笔记的内容。');
        }
        const content = asString(args.content) ?? '';
        if (!content.trim())
            return err('content 为空。请提供要追加的 Markdown 文本。');
        try {
            this.notes.append(content);
            const len = this.notes.currentLength;
            const notice = notesCapacityNotice(len, this.notes.limit);
            return ok('已追加到工作笔记（当前 ' + len + '/' + formatCharLimit(this.notes.limit) + ' 字符' +
                (this.notes.limit > 0 ? '，剩余 ' + (this.notes.limit - len) : '，未设上限') + '）。' + (notice ? '\n⚠ ' + notice.text : ''), '工作笔记已追加');
        }
        catch (e) {
            return err(e instanceof Error ? e.message : String(e));
        }
    }
    /** 给当前会话起一个简短名称：模型在收尾、输出完成标记之前调用。 */
    renameSessionTool(args) {
        if (!this.session.id)
            return err('当前没有绑定会话，无法命名。');
        if (!this.sessionRenamer)
            return err('当前环境不支持会话改名。');
        const title = cleanSessionTitle(asString(args.title) ?? '');
        if (!title)
            return err('title 不能为空：请给一个 6~16 字、概括这次任务的简短名称，不要带标点。');
        const applied = this.sessionRenamer(this.session.id, title);
        if (!applied)
            return err('会话改名失败：会话可能已被删除。');
        this.session.title = applied;
        return ok('会话已命名为「' + applied + '」。', '命名 ' + applied);
    }
    /**
     * 跨会话检索历史对话（只读）：让模型能翻看过往会话里怎么做的，用于对比。
     * 关键词按空格拆分、需全部命中；scope='all' 时连同工具产物与工作记录/笔记一起搜。
     */
    searchSessionsTool(args) {
        if (!this.sessionSearcher)
            return err('当前环境不支持历史检索。');
        const query = (asString(args.query) ?? '').trim();
        if (!query)
            return err('query 不能为空：请给出要检索的关键词，多个关键词用空格分隔（需同时命中）。');
        const scope = (asString(args.scope) || '').trim().toLowerCase() === 'all' ? 'all' : 'chat';
        const limit = asInt(args.limit, 8);
        let report;
        try {
            report = this.sessionSearcher(query, {
                scope,
                maxGroups: Math.min(20, Math.max(1, limit)),
                maxPerSession: 3,
            });
        }
        catch (e) {
            return err('历史检索失败：' + (e instanceof Error ? e.message : String(e)));
        }
        if (report.groups.length === 0) {
            return ok('没有历史会话命中「' + query + '」（已扫描 ' + report.scanned + ' 个会话，范围 ' + scope + '）。' +
                (scope === 'chat' ? '可以试 scope=all 把工具输出与工作记录/笔记也纳入检索。' : ''), '历史检索：无命中');
        }
        // 面向模型的文本：每条命中给「会话标题 + 时间 + 来源 + 片段」，便于直接对比
        const lines = [];
        lines.push('历史检索「' + query + '」命中 ' + report.groups.length + ' 个会话 / 共 ' + report.totalHits +
            ' 条（范围 ' + scope + '，已扫描 ' + report.scanned + ' 个会话' + (report.truncated ? '，结果已截断' : '') + '）：');
        report.groups.forEach((g, gi) => {
            const at = new Date(g.updatedAt);
            const when = (at.getMonth() + 1) + '-' + at.getDate() + ' ' +
                String(at.getHours()).padStart(2, '0') + ':' + String(at.getMinutes()).padStart(2, '0');
            lines.push('');
            lines.push((gi + 1) + '. 《' + g.title + '》' + (when ? '（' + when + '更新）' : '') + ' 命中 ' + g.hitCount + ' 条');
            for (const h of g.hits) {
                const tag = h.kind === 'session-title' ? '标题' : h.kind;
                lines.push('   - [' + tag + (h.time ? ' ' + h.time : '') + '] ' + h.snippet);
            }
            if (g.hitCount > g.hits.length)
                lines.push('   - ……另有 ' + (g.hitCount - g.hits.length) + ' 条命中未列出');
        });
        lines.push('');
        lines.push('提示：这是只读检索，未改动任何会话。要对比细节时，可再用 read_file 打开该会话的记录' +
            '（<工作空间>/sessions/<会话id>/）或让用户切换会话。');
        return ok(lines.join('\n'), '历史检索 ' + report.groups.length + ' 个会话');
    }
    readNotes() {
        const md = this.notes.read();
        const notice = notesCapacityNotice(md.length, this.notes.limit);
        return ok('当前工作笔记（' + md.length + '/' + formatCharLimit(this.notes.limit) + ' 字符）：' +
            (notice ? '\n⚠ ' + notice.text : '') + '\n' + md, '读取工作笔记');
    }
    // ------------------------------------------------------------ OpenClaw 对齐工具
    /** 在工作空间（或指定目录）执行一条命令。默认 PowerShell，其他平台用 /bin/sh。 */
    // ------------------------------------------------------------ 命令执行（可后台）
    /**
     * 全局技巧库（跨会话共享）：add / use / list / remove。
     * add 会强制脱敏；内容涉及项目信息时直接拒绝，不静默写入。
     */
    /**
     * 场景切换工具：只改设置里的 toolScene，由外层落盘并广播。
     * 有 resolver 时会话级场景已落盘，本轮后续解析会立刻读到新值；无 resolver 时同步 this.settings。
     */
    setSceneTool(args) {
        const sceneCfg = this.sceneFor();
        const current = getScene(sceneCfg.toolScene);
        const options = SCENES.map((x) => x.id + '=' + x.label).join('、');
        const raw = (asString(args.scene) || '').trim().toLowerCase();
        if (!raw) {
            const state = sceneCfg.sceneGuideEnabled ? '已开启（会注入指引）' : '已在设置里关闭（只切档位、不注入指引）';
            return ok('当前工具场景: ' + current.label + '（' + current.id + '）；场景指引' + state + '\n可选场景: ' + options, '工具场景 · ' + current.label);
        }
        if (!isSceneId(raw))
            return err('未知场景 ' + raw + '。可选: ' + options);
        if (!this.sceneApplier)
            return err('当前环境不支持切换工具场景（未注册 setSceneApplier）。请到网页设置面板「工具场景」里切换。');
        const applied = this.sceneApplier(this.session.id, raw);
        if (!isSceneId(applied))
            return err('切换工具场景失败：外部设置未接受 ' + raw + '。');
        // 有 resolver 时会话级场景已落盘，全局设置保持不动；无 resolver 时保留旧的全局覆盖行为
        if (!this.sceneResolver)
            this.settings = { ...this.settings, toolScene: applied };
        const next = getScene(applied);
        return ok('已切换到工具场景「' + next.label + '」（' + next.id + '）：下一轮请求起按该场景注入工具指引，并按场景增强工具描述。\n' + next.tagline, '工具场景 → ' + next.label);
    }
    /** 办公协同：共享文档（office/docs 下的 Markdown，可直接打开与转交）。 */
    officeDocTool(args) {
        const action = (asString(args.action) || '').trim().toLowerCase();
        const store = new OfficeStore(this.settings.workspacePath);
        const kindRaw = (asString(args.kind) || '').trim().toLowerCase();
        const kind = isDocKind(kindRaw) ? kindRaw : undefined;
        if (kindRaw && !kind)
            return err('kind 只能是 ' + DOC_KINDS.join(' / ') + '（留空则写普通文档）。');
        try {
            if (!action || action === 'list') {
                const docs = store.listDocs();
                if (docs.length === 0) {
                    return ok('office/docs 还没有文档（目录：' + store.docsDir +
                        '）。用 office_doc {action:"write", name:"2026-11-21-周会纪要", kind:"meeting"} 生成一篇带骨架的初稿。', '暂无办公文档');
                }
                const lines = ['office/docs（' + docs.length + ' 篇，按更新时间倒序）:'];
                for (const d of docs) {
                    lines.push('- ' + d.name + (d.title ? ' ｜ ' + d.title : '') + '（' + d.bytes + ' 字节，' + d.updatedAt + '）');
                }
                return ok(lines.join('\n'), '办公文档 · ' + docs.length + ' 篇');
            }
            if (action === 'read') {
                const r = store.readDoc(args.name, asInt(args.max_chars, 20000));
                const tail = r.truncated
                    ? '\n\n[已截断] 本次只返回前 ' + r.text.length + ' 字符；需要更多请调大 max_chars，或用 read_file 按 offset 分段读。'
                    : '';
                return ok('文档 ' + r.name + '（' + r.file + '，共 ' + r.bytes + ' 字节）:\n' + r.text + tail, '打开文档 · ' + r.name);
            }
            if (action === 'write') {
                const r = store.writeDoc(args.name, kind, asString(args.content), asBool(args.overwrite, false));
                return ok((r.created ? '已创建文档 ' : '已覆盖文档 ') + r.name + '（' + r.file + '，' + r.bytes + ' 字节' +
                    (r.created ? '' : '；原件已留底在 office/docs/.history') + '）。', (r.created ? '新建文档 · ' : '更新文档 · ') + r.name);
            }
            if (action === 'append') {
                const r = store.appendDoc(args.name, asString(args.content) ?? '', kind);
                return ok((r.created ? '已创建并写入 ' : '已追加到 ') + r.name + '（' + r.file + '，' + r.bytes + ' 字节）。', '追加文档 · ' + r.name);
            }
            return err('action 只能是 list / read / write / append。');
        }
        catch (e) {
            if (e instanceof OfficeError)
                return err(e.message);
            return err('办公文档操作失败: ' + (e instanceof Error ? e.message : String(e)));
        }
    }
    /** 办公协同：待办看板（office/todos.json）。 */
    officeTodoTool(args) {
        const action = (asString(args.action) || '').trim().toLowerCase();
        const store = new OfficeStore(this.settings.workspacePath);
        try {
            if (!action || action === 'list') {
                const items = store.listTodos();
                return ok('待办清单（' + store.todosFile + '）\n' + formatTodoList(items, todayText()), '待办 · ' + items.length + ' 条');
            }
            if (action === 'add') {
                const it = store.addTodo({
                    title: asString(args.title),
                    owner: asString(args.owner),
                    due: asString(args.due),
                    status: asString(args.status),
                    note: asString(args.note),
                });
                return ok('已添加待办 [' + it.id + '] ' + it.title + '（' + (it.owner || '负责人未定') + ' · ' +
                    (it.due ? '截止 ' + it.due : '截止未定') + ' · ' + todoStatusLabel(it.status) + '）', '新增待办 [' + it.id + ']');
            }
            if (action === 'update') {
                const it = store.updateTodo(asString(args.id) ?? '', {
                    title: asString(args.title),
                    owner: asString(args.owner),
                    due: asString(args.due),
                    status: asString(args.status),
                    note: asString(args.note),
                });
                return ok('已更新待办 [' + it.id + '] ' + it.title + '：' + (it.owner || '负责人未定') + ' · ' +
                    (it.due ? '截止 ' + it.due : '截止未定') + ' · ' + todoStatusLabel(it.status), '更新待办 [' + it.id + ']');
            }
            if (action === 'remove') {
                const it = store.removeTodo(asString(args.id) ?? '');
                return ok('已删除待办 [' + it.id + '] ' + it.title + '。', '删除待办 [' + it.id + ']');
            }
            return err('action 只能是 list / add / update / remove。');
        }
        catch (e) {
            if (e instanceof OfficeError)
                return err(e.message);
            return err('待办操作失败: ' + (e instanceof Error ? e.message : String(e)));
        }
    }
    globalTipsTool(args) {
        const action = (asString(args.action) || 'list').trim().toLowerCase();
        const stats = this.tips.stats();
        if (this.session.subSession && (action === 'add' || action === 'remove')) {
            return err('子会话对全局技巧库只读：只能 list 查看、use 记频次。请把要沉淀的技巧写进自己的工作记录，回报主会话由它决定是否入库。');
        }
        if (action === 'add') {
            const text = asString(args.text) ?? '';
            if (!text.trim())
                return err('text 不能为空：请用一两句话写下通用工具技巧。');
            const r = this.tips.add(text, [this.session.id, this.session.title]);
            if (!r.ok)
                return err(r.reason || '写入技巧库失败。');
            const parts = [];
            parts.push(r.reinforced
                ? '已合并到既有条目 ' + r.id + '（内容等价，利用频次 +1）'
                : '已加入全局技巧库：' + r.id);
            if (r.redactions && r.redactions.length > 0)
                parts.push('已脱敏：' + r.redactions.join('、') + '（替换为占位符）');
            if (r.truncated)
                parts.push('内容过长，已截断到 ' + TIP_MAX_CHARS + ' 字符');
            if (r.evicted && r.evicted.length > 0) {
                parts.push('容量超限，已按利用频次从低到高清除 ' + r.evicted.length + ' 条：' + r.evicted.join('、'));
            }
            parts.push('当前 ' + r.stats.count + ' 条 / ' + r.stats.chars + '/' + r.stats.max + ' 字符。');
            return ok(parts.join('\n'), '技巧库 ' + r.stats.count + ' 条');
        }
        if (action === 'use') {
            const ids = [];
            const one = asString(args.id);
            if (one && one.trim())
                ids.push(one.trim());
            if (Array.isArray(args.ids)) {
                for (const v of args.ids)
                    if (typeof v === 'string' && v.trim())
                        ids.push(v.trim());
            }
            if (ids.length === 0)
                return err('use 需要 id（或 ids 数组）：请传入技巧条目的 id。');
            const times = asInt(args.times, 1);
            const hit = [];
            const miss = [];
            for (const id of ids) {
                const r = this.tips.markUsed(id, times);
                if (r.ok && r.tip)
                    hit.push(id + '（累计 ' + r.tip.uses + ' 次）');
                else
                    miss.push(id);
            }
            const msg = [];
            if (hit.length > 0)
                msg.push('已记录利用频次：' + hit.join('、'));
            if (miss.length > 0)
                msg.push('未找到条目：' + miss.join('、') + '（可能已被容量淘汰，可用 list 确认）');
            return ok(msg.join('\n'), '记录频次 ' + hit.length + ' 条');
        }
        if (action === 'remove') {
            const id = (asString(args.id) || '').trim();
            if (!id)
                return err('remove 需要 id。');
            const removed = this.tips.remove(id);
            if (!removed)
                return err('未找到条目 ' + id + '。');
            const now = this.tips.stats();
            return ok('已删除 ' + id + '，当前 ' + now.count + ' 条 / ' + now.chars + '/' + now.max + ' 字符。', '删除 ' + id);
        }
        if (action === 'list') {
            const entries = this.tips.list();
            const head = '全局技巧库：' + stats.count + ' 条 / ' + stats.chars + '/' + stats.max + ' 字符' +
                (this.settings.globalTipsEnabled ? '（已启用，会附加到每次请求）' : '（用户已关闭，不会附加到请求）');
            if (entries.length === 0)
                return ok(head + '\n（暂无条目）');
            const body = entries.map((e) => '- [' + e.id + '] 用 ' + e.uses + ' 次｜' + e.text).join('\n');
            return ok(head + '\n' + body, '技巧库 ' + stats.count + ' 条');
        }
        return err('未知 action: ' + action + '。可用 add / use / list / remove。');
    }
    /** 发布子会话：主会话派发独立子任务，立刻返回、不等待子会话完成。 */
    spawnSubSessionTool(args) {
        if (this.session.subSession) {
            return err('子会话不能再发布子会话（只允许一层）：请把需要并行的部分写清楚回报给主会话，由主会话统一派发。');
        }
        if (!this.subSessionSpawner)
            return err('当前环境不支持子会话（未注册 spawn_sub_session 能力）。');
        const prompt = (asString(args.prompt) ?? '').trim();
        if (!prompt)
            return err('prompt 不能为空：请写清交付物、范围边界、验收标准与要沿用的风格口径。');
        const sceneCfg = this.sceneFor(this.session.id);
        const spec = getScene(sceneCfg.toolScene);
        if (!spec.subSessions) {
            return err('场景「' + spec.label + '」不使用子会话：这类任务依赖单线连续的上下文与状态（对话/操作连续性），拆开会让风格与状态走样。请直接在本会话完成。');
        }
        const title = cleanSessionTitle(asString(args.title) ?? '') || '子任务';
        const r = this.subSessionSpawner(this.session.id, { title, prompt });
        if (!r.ok)
            return err(r.error || '发布子会话失败。');
        const styleNote = spec.subSessionBrief ? '\n统一要求（已随任务同步给子会话）：' + spec.subSessionBrief : '';
        return ok('已发布子会话「' + (r.title || title) + '」（' + (r.sessionId || '') + '，场景 ' +
            getScene(r.scene || sceneCfg.toolScene).label + '）。它在后台独立执行，你不必等待：继续做自己的部分，' +
            '它的里程碑进度会以 system 项实时回传；需要汇总时调用 sub_session_status。' + styleNote, '子会话 ' + (r.title || title));
    }
    /** 查询子会话进度（只读汇总，便于主会话收口）。 */
    subSessionStatusTool(args) {
        if (!this.subSessionLister)
            return err('当前环境不支持查询子会话进度（未注册 lister）。');
        const list = this.subSessionLister(this.session.id);
        if (list.length === 0)
            return ok('当前会话没有子会话。', '无子会话');
        const only = (asString(args.session_id) || '').trim();
        const rows = only ? list.filter((x) => x.id === only) : list;
        if (rows.length === 0) {
            return err('未找到子会话 ' + only + '（当前可用：' + list.map((x) => x.id).join('、') + '）。');
        }
        const lines = rows.map((x) => '- ' + x.id + '「' + x.title + '」' + (x.running ? '运行中' : '已停止') + '｜' + x.status +
            '｜第 ' + x.turn + ' 轮' + (x.lastText ? '｜最近：' + x.lastText : ''));
        return ok('子会话进度：\n' + lines.join('\n'), '子会话 ' + rows.length + ' 个');
    }
    runningJobCount() {
        let n = 0;
        for (const j of this.jobs.values())
            if (!j.proc.done)
                n++;
        return n;
    }
    /** 登记任务：已完成任务只保留最近 N 条，避免无限增长。 */
    registerJob(command, cwd, proc) {
        const job = {
            id: 'exec-' + ++this.jobSeq,
            command,
            cwd,
            startedAt: Date.now(),
            endedAt: 0,
            proc,
            seenOut: 0,
            seenErr: 0,
        };
        this.jobs.set(job.id, job);
        void proc.result.then(() => {
            job.endedAt = Date.now();
        });
        const finished = [...this.jobs.values()].filter((j) => j.proc.done).sort((a, b) => a.startedAt - b.startedAt);
        while (finished.length > KEEP_FINISHED_JOBS) {
            const dead = finished.shift();
            if (dead)
                this.jobs.delete(dead.id);
        }
        return job;
    }
    /** 等任务结束，最多等 waitMs；返回是否已结束（waitMs<=0 立即返回当前状态）。 */
    async waitJob(job, waitMs, signal) {
        if (job.proc.done)
            return true;
        if (waitMs <= 0)
            return false;
        return await new Promise((resolve, reject) => {
            let settled = false;
            let timer = null;
            const onAbort = () => {
                if (settled)
                    return;
                settled = true;
                if (timer)
                    clearTimeout(timer);
                if (signal)
                    signal.removeEventListener('abort', onAbort);
                reject(new Error('已中断'));
            };
            const settle = (v) => {
                if (settled)
                    return;
                settled = true;
                if (timer)
                    clearTimeout(timer);
                if (signal)
                    signal.removeEventListener('abort', onAbort);
                resolve(v);
            };
            timer = setTimeout(() => settle(false), waitMs);
            void job.proc.result.then(() => settle(true));
            if (signal) {
                if (signal.aborted)
                    onAbort();
                else
                    signal.addEventListener('abort', onAbort, { once: true });
            }
        });
    }
    /** 任务状态文本；drain=true 时把本次返回的输出记入游标（下次只给增量）。 */
    jobText(job, drain) {
        const p = job.proc;
        const lines = [];
        lines.push('任务 ID: ' + job.id);
        lines.push('命令: ' + truncate(job.command, 400));
        lines.push('工作目录: ' + job.cwd);
        const endAt = p.done ? job.endedAt || Date.now() : Date.now();
        const secs = ((endAt - job.startedAt) / 1000).toFixed(1);
        lines.push(p.done
            ? '状态: 已结束 · 退出码 ' + p.code + (p.timedOut ? '（已超时并终止）' : '') + ' · 用时 ' + secs + ' 秒'
            : '状态: 运行中 · 已运行 ' + secs + ' 秒');
        const newOut = p.outText.slice(job.seenOut);
        const newErr = p.errText.slice(job.seenErr);
        if (drain) {
            job.seenOut = p.outText.length;
            job.seenErr = p.errText.length;
        }
        if (newOut.trim())
            lines.push('--- 新增 stdout ---\n' + truncate(newOut.trim(), 200_000));
        else
            lines.push(p.done ? '（没有新增 stdout）' : '（暂无新增 stdout）');
        if (newErr.trim())
            lines.push('--- 新增 stderr ---\n' + truncate(newErr.trim(), 40_000));
        if (p.truncated)
            lines.push('（输出超过 512KB 上限，更早的内容已被丢弃）');
        if (!p.done) {
            lines.push('任务仍在后台运行，不影响继续做别的事：用 exec_output {job_id:"' + job.id +
                '", wait_ms:5000} 取新输出，或用 exec_kill {job_id:"' + job.id + '"} 终止。');
        }
        return lines.join('\n');
    }
    /** 同步结束的常规输出（与旧版一致）。 */
    foregroundResult(res, cwd) {
        const parts = [];
        parts.push('退出码: ' +
            res.code +
            (res.timedOut ? '（已超时并终止）' : '') +
            (res.forced ? '（输出管道未关闭，已强制结算）' : ''));
        parts.push('工作目录: ' + cwd);
        if (res.stdout.trim())
            parts.push('--- stdout ---\n' + truncate(res.stdout.trim(), 200_000));
        if (res.stderr.trim())
            parts.push('--- stderr ---\n' + truncate(res.stderr.trim(), 40_000));
        return { text: parts.join('\n'), isError: res.code !== 0 };
    }
    /** 删除任务记录。 */
    forgetJob(job) {
        this.jobs.delete(job.id);
    }
    /** 服务退出时终止所有后台任务，避免留下孤儿进程。 */
    dispose() {
        for (const j of this.jobs.values())
            j.proc.killTree();
        this.jobs.clear();
    }
    /**
     * 在工作空间（或指定目录）执行一条命令。
     * background=true 或 wait_ms 到期都会立即返回任务 ID，命令继续在后台跑，
     * 模型可以接着做下一件事，再用 exec_output / exec_kill 处理。
     */
    async execCommand(args, signal) {
        if (!this.settings.allowShell) {
            return err('shell 工具已被禁用：设置 → 工具权限 → 允许执行命令 打开后再试。');
        }
        const command = (asString(args.command) || '').trim();
        if (!command)
            return err('command 不能为空');
        const delHit = detectDeleteCommand(command);
        if (delHit) {
            return err('拒绝执行：命令包含删除类操作（' + delHit + '）。删除文件/目录必须走 delete_path 工具（在 设置 → 工具权限 可勾选「删除前需用户确认」，勾选后每次都会请你确认）；用 exec_command 绕过删除的行为一律被拒绝。如需删除，请改用 delete_path；如需用户手动删除，请在正文说明。');
        }
        const cwdRaw = asString(args.cwd);
        const cwd = cwdRaw && cwdRaw.trim() ? normalizePath(cwdRaw) : this.settings.workspacePath;
        if (!fs.existsSync(cwd))
            return err('工作目录不存在: ' + cwd);
        const background = asBool(args.background, false);
        const waitMs = background ? 0 : Math.min(600_000, Math.max(0, asInt(args.wait_ms, 0)));
        const defaultTimeout = background || waitMs > 0
            ? Math.max(this.settings.shellTimeoutMs, 600_000)
            : this.settings.shellTimeoutMs;
        const timeout = Math.min(1_800_000, Math.max(1000, asInt(args.timeout_ms, defaultTimeout)));
        if (background && this.runningJobCount() >= MAX_RUNNING_JOBS) {
            return err('后台任务已达上限 ' + MAX_RUNNING_JOBS + ' 个：先用 exec_output 查看，exec_kill 结束不再需要的任务。');
        }
        const win = process.platform === 'win32';
        const proc = new Proc(win ? 'powershell.exe' : '/bin/sh', 
        // Windows 侧统一包一层修复：中文输出编码 + 原生命令退出码透传 + `>` 重定向编码
        win ? ['-NoProfile', '-NonInteractive', '-Command', psWrap(command)] : ['-lc', command], { cwd, timeoutMs: timeout, signal: background ? undefined : signal });
        const job = this.registerJob(command, cwd, proc);
        if (background) {
            // 只给极短窗口，尽量把“立刻失败”的报错带回去，但绝不阻塞模型
            await this.waitJob(job, 200, signal).catch(() => false);
            return {
                text: '已在后台启动，不会阻塞后续操作。\n' + this.jobText(job, true),
                isError: false,
                display: '后台任务 ' + job.id,
            };
        }
        if (waitMs > 0) {
            const finished = await this.waitJob(job, waitMs, signal);
            if (!finished) {
                return {
                    text: '命令在 ' + waitMs + ' 毫秒内没有结束，已转入后台继续执行（没有中断）。可以先去干别的，稍后用 exec_output 取输出。\n' +
                        this.jobText(job, true),
                    isError: false,
                    display: '后台任务 ' + job.id,
                };
            }
            return this.foregroundResult(await proc.result, cwd);
        }
        const res = await proc.result;
        this.forgetJob(job);
        return this.foregroundResult(res, cwd);
    }
    /** 查看后台任务：不带 job_id 列出全部；带 job_id 取状态 + 增量输出，可用 wait_ms 等一会儿。 */
    async execOutput(args, signal) {
        const idRaw = (asString(args.job_id) || '').trim();
        if (!idRaw) {
            const list = [...this.jobs.values()].sort((a, b) => a.startedAt - b.startedAt);
            if (!list.length)
                return ok('当前没有后台任务。');
            const lines = list.map((j) => '· ' + j.id + ' [' + (j.proc.done ? '已结束 ' + j.proc.code : '运行中') + '] ' +
                truncate(j.command.replace(/\s+/g, ' '), 80));
            return ok('后台任务（' + list.length + ' 个）：\n' + lines.join('\n'), '后台任务列表');
        }
        const job = this.jobs.get(idRaw);
        if (!job)
            return err('未找到任务 ' + idRaw + '（不带 job_id 调用 exec_output 可以列出全部任务）');
        const waitMs = Math.min(600_000, Math.max(0, asInt(args.wait_ms, 0)));
        if (waitMs > 0 && !job.proc.done)
            await this.waitJob(job, waitMs, signal);
        return ok(this.jobText(job, true), job.id);
    }
    /** 终止后台任务（整棵进程树）。 */
    execKill(args) {
        const id = (asString(args.job_id) || '').trim();
        if (!id)
            return err('job_id 不能为空');
        const job = this.jobs.get(id);
        if (!job)
            return err('未找到任务 ' + id);
        if (job.proc.done)
            return ok('任务 ' + id + ' 已经结束（退出码 ' + job.proc.code + '），无需终止。');
        job.proc.killTree();
        return ok('已发送终止信号：' + id + '（整棵进程树）。稍后用 exec_output 确认退出码。', '终止 ' + id);
    }
    /** 抓取网页并转成纯文本。 */
    async webFetch(args, signal) {
        const url = (asString(args.url) || '').trim();
        if (!url)
            return err('url 不能为空');
        if (!/^https?:\/\//i.test(url))
            return err('只支持 http/https 链接');
        const maxChars = Math.min(400_000, Math.max(500, asInt(args.max_chars, 60_000)));
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 30_000);
        const onAbort = () => controller.abort();
        if (signal.aborted)
            onAbort();
        else
            signal.addEventListener('abort', onAbort, { once: true });
        try {
            const resp = await fetch(url, {
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ContinuousAgent/1.0',
                    Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
                    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
                },
                redirect: 'follow',
                signal: controller.signal,
            });
            const ctype = resp.headers.get('content-type') || '';
            const raw = await resp.text();
            let text = raw;
            let title = '';
            if (/html|xml/i.test(ctype) || /^\s*</.test(raw)) {
                const m = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
                if (m && m[1])
                    title = htmlToText(m[1]);
                text = htmlToText(raw);
            }
            const head = [
                'URL: ' + url + '（最终 ' + (resp.url || url) + '）',
                '状态: HTTP ' + resp.status,
                title ? '标题: ' + title : '',
                ctype ? '类型: ' + ctype : '',
            ].filter(Boolean).join('\n');
            const body = truncate(text.trim(), maxChars);
            return { text: head + '\n\n' + (body || '（正文为空）'), isError: !resp.ok };
        }
        catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            return err('抓取失败: ' + (msg.includes('abort') ? '请求超时或已中断' : msg));
        }
        finally {
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
        }
    }
    /** 精确替换片段（默认要求唯一匹配）。 */
    editFile(args) {
        const rawPath = asString(args.path) || '';
        if (!rawPath.trim())
            return err('path 不能为空');
        const file = normalizePath(rawPath);
        if (!this.isWritable(file)) {
            return err('edit_file 只允许修改工作空间或已授权目录内的文件。可写范围：' + this.settings.workspacePath +
                '。如确需修改其他目录，请先调用 request_write_access 申请。');
        }
        if (!fs.existsSync(file))
            return err('文件不存在: ' + file);
        const oldText = asString(args.old_text) ?? '';
        const newText = asString(args.new_text) ?? '';
        if (!oldText)
            return err('old_text 不能为空');
        const replaceAll = asBool(args.replace_all, false);
        const content = fs.readFileSync(file, 'utf8');
        const count = content.split(oldText).length - 1;
        if (count === 0)
            return err('未找到要替换的片段（空白与缩进必须完全一致）');
        if (count > 1 && !replaceAll) {
            return err('该片段出现 ' + count + ' 次，请提供更长的唯一片段，或设 replace_all=true');
        }
        const replaced = replaceAll
            ? replaceLiteralAll(content, oldText, newText)
            : replaceLiteralOnce(content, oldText, newText);
        const next = replaced.text;
        // 防御：结果长度必须等于「原文 - 旧片段 + 新片段」的算术预期；
        // 不一致说明替换文本被当成模式展开了，宁可报错也不写盘。
        const expectedLen = content.length + replaced.count * (newText.length - oldText.length);
        if (next.length !== expectedLen) {
            return err('替换结果长度异常（预期 ' + expectedLen + '，实际 ' + next.length + '），已放弃写入以免损坏文件');
        }
        const backup = this.backups.snapshot(file, content, 'edit_file', this.session.id);
        fs.writeFileSync(file, next, 'utf8');
        return ok('已修改 ' + file + '（替换 ' + (replaceAll ? count : 1) + ' 处；' + content.length + ' → ' + next.length + ' 字符）' +
            this.backupNote(backup), 'edit_file');
    }
    /** 批量精确替换：一次提交多组 old/new。 */
    applyPatch(args) {
        const rawPath = asString(args.path) || '';
        if (!rawPath.trim())
            return err('path 不能为空');
        const file = normalizePath(rawPath);
        if (!this.isWritable(file)) {
            return err('apply_patch 只允许修改工作空间或已授权目录内的文件。可写范围：' + this.settings.workspacePath +
                '。如确需修改其他目录，请先调用 request_write_access 申请。');
        }
        if (!fs.existsSync(file))
            return err('文件不存在: ' + file);
        const edits = Array.isArray(args.edits) ? args.edits : null;
        if (!edits || edits.length === 0)
            return err('edits 不能为空（数组，元素为 {old_text,new_text}）');
        let content = fs.readFileSync(file, 'utf8');
        // 整批改动前只备份一次：一次工具调用对应一份可撤回状态
        const backup = this.backups.snapshot(file, content, 'apply_patch', this.session.id);
        const applied = [];
        for (let i = 0; i < edits.length; i++) {
            const raw = edits[i];
            if (!raw || typeof raw !== 'object')
                return err('第 ' + (i + 1) + ' 个 edit 不是对象');
            const item = raw;
            const oldText = asString(item.old_text) ?? '';
            const newText = asString(item.new_text) ?? '';
            if (!oldText)
                return err('第 ' + (i + 1) + ' 个 edit 缺少 old_text');
            const count = content.split(oldText).length - 1;
            if (count === 0) {
                fs.writeFileSync(file, content, 'utf8');
                return err('第 ' + (i + 1) + ' 个 edit 未找到片段；已写入前面的 ' + applied.length + ' 处修改');
            }
            if (count > 1 && !asBool(item.replace_all, false)) {
                fs.writeFileSync(file, content, 'utf8');
                return err('第 ' + (i + 1) + ' 个 edit 匹配到 ' + count + ' 处，请补充上下文或设 replace_all=true');
            }
            const replaced = asBool(item.replace_all, false)
                ? replaceLiteralAll(content, oldText, newText)
                : replaceLiteralOnce(content, oldText, newText);
            // 防御：长度必须等于算术预期，否则放弃写入（见 replaceLiteralOnce 注释）
            const expectedLen = content.length + replaced.count * (newText.length - oldText.length);
            if (replaced.text.length !== expectedLen) {
                fs.writeFileSync(file, content, 'utf8');
                return err('第 ' + (i + 1) + ' 个 edit 的替换结果长度异常，已放弃写入以免损坏文件');
            }
            content = replaced.text;
            applied.push('#' + (i + 1) + ' 替换 ' + (asBool(item.replace_all, false) ? count : 1) + ' 处');
        }
        fs.writeFileSync(file, content, 'utf8');
        return ok('已更新 ' + file + '：\n' + applied.join('\n') + this.backupNote(backup), 'apply_patch');
    }
    /**
     * 文件改动备份管理：list 列出、restore 回滚、clear 清空。
     * 备份由 write_file 覆盖 / edit_file / apply_patch 在写盘前自动产生。
     */
    changedBackupTool(args) {
        const action = (asString(args.action) || 'list').trim().toLowerCase();
        const store = this.backups;
        if (action === 'list') {
            const entries = store.list();
            const st = store.stats();
            const head = '改动备份：' + st.count + ' 份 / ' + st.bytes + ' 字节，目录 ' + st.folder +
                (st.enabled ? '（上限 ' + st.max + ' 份）' : '（已关闭，不再产生新备份）');
            if (entries.length === 0)
                return ok(head + '\n（暂无备份）');
            const shown = entries.slice(0, 40).map((e) => '- ' + e.id + '｜原文件 ' + e.originalPath +
                '｜' + new Date(e.time).toLocaleString('zh-CN') + '｜' + e.size + ' 字节｜' + e.tool);
            const more = entries.length > 40 ? '\n…另有 ' + (entries.length - 40) + ' 份未列出' : '';
            return ok(head + '\n' + shown.join('\n') + more);
        }
        if (action === 'restore') {
            const id = (asString(args.id) || '').trim();
            if (!id) {
                const avail = store.list().slice(0, 10).map((e) => e.id);
                return err('restore 需要 id（备份文件名）。' +
                    (avail.length > 0 ? '可用的备份：' + avail.join('、') : '当前没有任何备份。'));
            }
            const r = store.restore(id, (p) => this.isWritable(p));
            return r.ok ? ok(r.text) : err(r.text);
        }
        if (action === 'clear') {
            const r = store.clear();
            return ok('已清空 ' + r.removed + ' 份改动备份（' + r.bytes + ' 字节）。');
        }
        return err('未知 action: ' + action + '。可用 list / restore / clear。');
    }
    /** 按正则搜索文件内容（跳过 node_modules/.git/dist 等）。 */
    searchFiles(args, signal) {
        const rawRoot = asString(args.root);
        const root = normalizePath(rawRoot && rawRoot.trim() ? rawRoot : this.settings.workspacePath);
        if (!this.isReadable(root))
            return this.readDenied(root);
        if (!fs.existsSync(root))
            return err('目录不存在: ' + root);
        const patternRaw = asString(args.pattern) || '';
        if (!patternRaw.trim())
            return err('pattern 不能为空（正则）');
        const flags = asBool(args.case_sensitive, false) ? '' : 'i';
        let re;
        try {
            re = new RegExp(patternRaw, flags);
        }
        catch (e) {
            return err('正则无效: ' + (e instanceof Error ? e.message : String(e)));
        }
        const glob = simpleGlob(asString(args.file_pattern) || '*');
        const maxResults = Math.min(300, Math.max(1, asInt(args.max_results, 80)));
        const maxBytes = Math.min(5_000_000, Math.max(1000, asInt(args.max_file_bytes, 512_000)));
        const skipDirs = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.cache', '.trash', '.venv', '__pycache__']);
        const results = [];
        const walk = (dir, depth) => {
            if (results.length >= maxResults || depth > 12 || signal.aborted)
                return;
            let entries;
            try {
                entries = fs.readdirSync(dir, { withFileTypes: true });
            }
            catch {
                return;
            }
            for (const ent of entries) {
                if (results.length >= maxResults || signal.aborted)
                    return;
                const full = path.join(dir, ent.name);
                if (ent.isDirectory()) {
                    if (!skipDirs.has(ent.name))
                        walk(full, depth + 1);
                    continue;
                }
                if (!ent.isFile() || !glob(ent.name))
                    continue;
                try {
                    const st = fs.statSync(full);
                    if (st.size > maxBytes)
                        continue;
                    const buf = fs.readFileSync(full);
                    if (looksBinary(buf))
                        continue;
                    const text = buf.toString('utf8');
                    const lines = text.split(/\r?\n/);
                    for (let i = 0; i < lines.length; i++) {
                        const line = lines[i] ?? '';
                        if (!re.test(line))
                            continue;
                        results.push(full + ':' + (i + 1) + ': ' + truncate(line.trim(), 240));
                        if (results.length >= maxResults)
                            return;
                    }
                }
                catch {
                    /* 跳过无法读取的文件 */
                }
            }
        };
        walk(root, 0);
        if (results.length === 0)
            return ok('未匹配到内容（根目录 ' + root + '）');
        return ok('共 ' + results.length + ' 条匹配:\n' + results.join('\n'), 'search_files ' + results.length + ' 条');
    }
    async clipboardRead() {
        if (process.platform !== 'win32')
            return err('剪贴板工具仅支持 Windows');
        const res = await runProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psPrefix('Get-Clipboard -Raw')], { timeoutMs: 15_000 });
        if (res.code !== 0)
            return err('读取剪贴板失败: ' + (res.stderr.trim() || res.stdout.trim()));
        const value = res.stdout.replace(/\r\n$/, '');
        return ok(value.trim() ? truncate(value, 100_000) : '（剪贴板为空）');
    }
    async clipboardWrite(args) {
        if (process.platform !== 'win32')
            return err('剪贴板工具仅支持 Windows');
        const text = asString(args.text) ?? '';
        if (!text)
            return err('text 不能为空');
        const res = await runProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psPrefix('$in = [Console]::In.ReadToEnd(); Set-Clipboard -Value $in')], { timeoutMs: 15_000, stdin: text });
        if (res.code !== 0)
            return err('写入剪贴板失败: ' + (res.stderr.trim() || res.stdout.trim()));
        return ok('已写入剪贴板（' + text.length + ' 字符）');
    }
    async launchApp(args) {
        if (!this.settings.allowLaunch) {
            return err('启动程序已被禁用：设置 → 工具权限 → 允许启动程序 打开后再试。');
        }
        const target = (asString(args.target) || '').trim();
        if (!target)
            return err('target 不能为空（可执行文件、文档或 URL）');
        const extra = asString(args.args) || '';
        if (process.platform === 'android')
            return await this.launchAndroidApp(target);
        const cwdRaw = asString(args.cwd);
        const cwd = cwdRaw && cwdRaw.trim() ? normalizePath(cwdRaw) : this.settings.workspacePath;
        if (process.platform === 'win32') {
            const ps = 'Start-Process -FilePath ' + psQuote(target) +
                (extra ? ' -ArgumentList ' + psQuote(extra) : '') +
                (fs.existsSync(cwd) ? ' -WorkingDirectory ' + psQuote(cwd) : '');
            const res = await runProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psPrefix(ps)], { timeoutMs: 20_000 });
            if (res.code !== 0)
                return err('启动失败: ' + (res.stderr.trim() || res.stdout.trim()));
            return ok('已启动: ' + target + (extra ? ' ' + extra : ''));
        }
        const res = await runProcess(target, extra ? extra.split(/\s+/) : [], { cwd, timeoutMs: 5000 });
        return res.code === 0 ? ok('已启动: ' + target) : err('启动失败: ' + (res.stderr.trim() || 'exit ' + res.code));
    }
    /**
     * 执行一段多行 PowerShell 脚本（Windows）。
     * 与 exec_command 的分工：exec_command 是「一条命令」，要过一遍 shell 的引号转义；
     * 本工具把脚本原样写到临时 .ps1（UTF-8 带 BOM，PS 5.1 才认中文）再用 -File 执行，
     * 多行 / 引号 / 中文注释都不需要转义，末尾统一透传原生命令退出码。
     */
    async powershellTool(args, signal) {
        if (process.platform !== 'win32') {
            return err('powershell 工具仅支持 Windows；当前平台请用 exec_command（/bin/sh -lc）。');
        }
        if (!this.settings.allowShell) {
            return err('shell 工具已被禁用：设置 → 工具权限 → 允许执行命令 打开后再试。');
        }
        const script = (asString(args.script) || '').trim();
        if (!script)
            return err('script 不能为空（要执行的 PowerShell 脚本，可多行）');
        const delHit = detectDeleteCommand(script);
        if (delHit) {
            return err('拒绝执行：脚本包含删除类操作（' + delHit + '）。删除文件/目录必须走 delete_path 工具；用 shell 绕过删除的行为一律被拒绝。');
        }
        const cwdRaw = asString(args.cwd);
        const cwd = cwdRaw && cwdRaw.trim() ? normalizePath(cwdRaw) : this.settings.workspacePath;
        if (!fs.existsSync(cwd))
            return err('工作目录不存在: ' + cwd);
        const timeout = Math.min(1_800_000, Math.max(1000, asInt(args.timeout_ms, this.settings.shellTimeoutMs)));
        const argsRaw = asString(args.args);
        const scriptArgs = Array.isArray(args.args)
            ? args.args.map((v) => String(v))
            : argsRaw && argsRaw.trim() ? [argsRaw] : [];
        const dir = path.join(os.tmpdir(), 'continuousagent-ps');
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, 'ps-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8) + '.ps1');
        // BOM 不能省：PS 5.1 会把无 BOM 的 UTF-8 按 ANSI 解码，中文变乱码、多字节序列还可能吃掉引号并静默跑偏
        const writeScript = (prelude) => {
            fs.writeFileSync(file, '\uFEFF' + prelude + PS_HELPER_FUNCS + script + PS_EXIT_TAIL, 'utf8');
        };
        const runFile = () => runProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, ...scriptArgs], { cwd, timeoutMs: timeout, signal, captureRaw: true });
        try {
            writeScript(PS_PRELUDE);
            const res = await runFile();
            // 通道 1（UTF-8）+ 通道 2（同一份原始字节改按 UTF-16LE / GBK 重解码）都在 decodePsRun 里完成
            let picked = {
                res,
                dec: decodePsRun(res),
                rerun: false,
            };
            // 通道 3：仍疑似乱码说明 PowerShell 自己用 UTF-8 解原生输出时就把字节换成了 U+FFFD（不可逆），
            // 只能按系统 OEM 控制台编码重跑一次（只改 prelude 的控制台编码，脚本原样）
            if (picked.dec.score > 0 && !picked.res.timedOut && !signal.aborted) {
                writeScript(PS_OEM_PRELUDE);
                const res2 = await runFile();
                const dec2 = decodePsRun(res2);
                if (dec2.score < picked.dec.score)
                    picked = { res: res2, dec: dec2, rerun: true };
            }
            const out = this.foregroundResult({ ...picked.res, stdout: picked.dec.stdout, stderr: picked.dec.stderr }, cwd);
            const note = psDecodeNote(picked.dec, picked.rerun);
            return {
                text: out.text +
                    (note ? '\n' + note : '') +
                    '\n脚本: ' + file +
                    '\n（脚本里可直接调 Write-Utf8File -Path <文件> -Text <文本> 写无 BOM 的 UTF-8）',
                isError: out.isError,
            };
        }
        finally {
            try {
                fs.unlinkSync(file);
            }
            catch {
                /* 临时脚本删不掉不影响结果 */
            }
        }
    }
    /**
     * 启动程序并拿回 PID（Start-Process -PassThru）。
     * 与 launch_app 的分工：launch_app 只保证「起来了」（参数按单个字符串透传）；
     * 本工具逐项传参数（含空格的自动加引号）、返回 PID 供后续判断，wait=true 时等它结束并返回退出码。
     */
    async startProgram(args, signal) {
        if (process.platform !== 'win32') {
            return err('start_program 工具仅支持 Windows；当前平台请用 launch_app，或 exec_command 里把命令放后台。');
        }
        if (!this.settings.allowLaunch) {
            return err('启动程序已被禁用：设置 → 工具权限 → 允许启动程序 打开后再试。');
        }
        const target = (asString(args.target) || '').trim();
        if (!target)
            return err('target 不能为空（可执行文件、文档或 URL）');
        const argsRaw = asString(args.args);
        const rawArgs = Array.isArray(args.args)
            ? args.args.map((v) => String(v))
            : argsRaw && argsRaw.trim() ? [argsRaw] : [];
        const cwdRaw = asString(args.cwd);
        const cwd = cwdRaw && cwdRaw.trim() ? normalizePath(cwdRaw) : this.settings.workspacePath;
        const wait = asBool(args.wait, false);
        const timeout = Math.min(1_800_000, Math.max(1000, asInt(args.timeout_ms, wait ? 300_000 : 60_000)));
        // Start-Process 的 -ArgumentList 会把数组用空格拼成一条命令行，含空格的参数必须自己带引号
        const quoted = rawArgs.map((a) => (/[\s"]/.test(a) ? '"' + a.replace(/"/g, '\\"') + '"' : a));
        const lines = [
            "$ErrorActionPreference='Stop'",
            '$p = Start-Process -FilePath ' + psQuote(target) +
                (quoted.length ? ' -ArgumentList @(' + quoted.map(psQuote).join(',') + ')' : '') +
                (fs.existsSync(cwd) ? ' -WorkingDirectory ' + psQuote(cwd) : '') +
                ' -PassThru',
            "Write-Output ('pid=' + $p.Id)",
        ];
        if (wait) {
            lines.push('$p.WaitForExit()');
            lines.push("Write-Output ('exit=' + $p.ExitCode)");
        }
        const res = await runProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psPrefix(lines.join('\r\n'))], { timeoutMs: timeout, signal });
        const out = res.stdout.trim();
        if (res.code !== 0 || !/pid=(\d+)/.test(out)) {
            return err('启动失败: ' + (res.stderr.trim() || out || 'exit ' + res.code));
        }
        const pid = /pid=(\d+)/.exec(out)?.[1] || '';
        const exitMatch = /exit=(-?\d+)/.exec(out);
        return ok('已启动: ' + target + (rawArgs.length ? ' ' + rawArgs.join(' ') : '') +
            '\nPID: ' + pid +
            (wait && exitMatch ? '\n已等待退出，退出码: ' + exitMatch[1] : '\n（未等待退出；需要等它结束就传 wait=true）') +
            (res.stderr.trim() ? '\n--- stderr ---\n' + truncate(res.stderr.trim(), 4000) : ''), wait ? '启动并等待 · PID ' + pid : '启动程序 · PID ' + pid);
    }
    /**
     * 安卓启动应用：手机没有「可执行文件路径」，target 只能是包名或应用名。
     * 应用名先经 app_list 模糊匹配；命中多个时**不自动挑**（避免误启动），把候选还给模型重选。
     */
    async launchAndroidApp(target) {
        if (/^https?:\/\//i.test(target)) {
            return err('手机上 launch_app 不能直接开网址：需要网页内容用 web_fetch；需要浏览器界面就先 launch_app 浏览器包名。');
        }
        const looksPackage = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/i.test(target);
        let pkg = target;
        if (!looksPackage) {
            try {
                const res = await this.native.listApps(target, 20);
                if (!res.apps.length) {
                    return err('没找到名称含「' + target + '」的可启动应用：先调 app_list {filter:"' + target + '"} 确认真实包名。');
                }
                if (res.apps.length > 1) {
                    const cand = res.apps.slice(0, 10).map((a) => a.label + ' — ' + a.package).join('\n');
                    return err('「' + target + '」匹配到 ' + res.apps.length + ' 个应用，请改用包名重试：\n' + cand);
                }
                pkg = res.apps[0].package;
            }
            catch (e) {
                return err('解析应用名失败: ' + (e instanceof Error ? e.message : String(e)));
            }
        }
        try {
            const res = await this.native.launchApp(pkg);
            return ok('已启动应用：' + pkg + (res.activity ? '（' + res.activity + '）' : '') +
                '\n下一步用 ui_snapshot 确认界面已到前台，再开始点按 / 输入。', 'launch_app');
        }
        catch (e) {
            return err('启动失败: ' + (e instanceof Error ? e.message : String(e)));
        }
    }
    /** 安卓专属：列出可启动应用，让模型拿到准确包名（而不是凭记忆猜）。 */
    async appList(args) {
        if (process.platform !== 'android') {
            return err('app_list 只在安卓端可用；桌面上请用 process_list / list_windows。');
        }
        const filter = (asString(args.filter) || '').trim();
        const max = Math.min(200, Math.max(1, Number(args.max) || 40));
        try {
            const res = await this.native.listApps(filter, max);
            if (!res.apps.length) {
                return ok('没有匹配「' + filter + '」的可启动应用（filter 留空可列出全部）。', '未找到应用');
            }
            const rows = res.apps.map((a, i) => (i + 1) + '. ' + (a.label || '(无名称)') + ' — ' + a.package);
            const head = '可启动应用 ' + res.apps.length + ' 个' +
                (res.matched > res.apps.length ? '（共匹配 ' + res.matched + ' 个，已截断到 ' + max + '）' : '') + '：';
            return ok(head + '\n' + rows.join('\n') + '\n启动用 launch_app {target:"<包名>"}。', 'app_list');
        }
        catch (e) {
            return err('读取应用列表失败: ' + (e instanceof Error ? e.message : String(e)));
        }
    }
    async processList(args) {
        const filter = (asString(args.filter) || '').trim();
        if (process.platform === 'android') {
            // 手机上是 toybox ps：没有 -eo，用 -A -o PID,NAME 再 grep 过滤
            const res = await runProcess('/bin/sh', ['-c', 'ps -A -o PID,NAME' + (filter ? ' | grep -i ' + psQuote(filter) : '')], { timeoutMs: 15_000 });
            return ok(truncate(res.stdout.trim() || '（无结果）', 100_000), 'process_list');
        }
        if (process.platform !== 'win32') {
            const res = await runProcess('/bin/sh', ['-c', 'ps -eo pid,comm ' + (filter ? '| grep -i ' + psQuote(filter) : '')], { timeoutMs: 15_000 });
            return ok(truncate(res.stdout.trim() || '（无结果）', 100_000));
        }
        const where = filter
            ? '| Where-Object { $_.ProcessName -like ' + psQuote('*' + filter + '*') + ' -or $_.MainWindowTitle -like ' + psQuote('*' + filter + '*') + ' } '
            : '| Where-Object { $_.MainWindowTitle -ne \'\' } ';
        const ps = 'Get-Process ' + where +
            '| Sort-Object ProcessName | Select-Object -First 120 Id,ProcessName,MainWindowTitle ' +
            '| Format-Table -AutoSize | Out-String -Width 200';
        const res = await runProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psPrefix(ps)], { timeoutMs: 20_000 });
        if (res.code !== 0)
            return err('枚举进程失败: ' + (res.stderr.trim() || res.stdout.trim()));
        return ok(truncate(res.stdout.trim() || '（无结果）', 100_000), 'process_list');
    }
    /** 申请工作空间外的可写目录：用户在对话里确认一次，本会话内该目录（含子目录）即可写。 */
    async requestWriteAccess(args, signal) {
        const raw = asString(args.path) || '';
        if (!raw.trim())
            return err('path 不能为空');
        const target = normalizePath(raw);
        if (this.isWritable(target))
            return ok('该路径已可写（工作空间或已授权目录）：' + target);
        const s = this.settings;
        if (!s.allowPathRequests) {
            return err('已禁用“申请工作空间外目录”。请用户在 设置 → 工具权限 里手动添加白名单目录，或打开该开关。');
        }
        if (!this.broker)
            return err('当前没有可用的授权交互（浏览器未连接）。请用户在设置里添加白名单目录。');
        if (!fs.existsSync(target))
            return err('路径不存在，无法授权: ' + target);
        const reason = asString(args.reason) || '';
        const granted = await this.broker.ask(target, reason, 'write', signal);
        if (!granted) {
            return err('用户拒绝了对该路径的写权限：' + target + '。不要反复重试，改为在正文说明需要用户手动放行。');
        }
        this.addGrant(target);
        return ok('已获得写权限（本会话有效，含子目录）：' + target +
            '。现在可以对它使用 write_file / edit_file / apply_patch / delete_path。', '已授权 ' + target);
    }
    /** 申请工作空间外的可读路径（仅严格读取模式生效）：用户确认一次，本会话内该路径（含子目录）即可读。 */
    async requestReadAccess(args, signal) {
        if (!this.settings.strictReadMode) {
            return ok('当前未开启「读取申请（严格模式）」，读取工作空间外的路径无需申请，可直接调用 read_file / list_directory 等。');
        }
        const raw = asString(args.path) || '';
        if (!raw.trim())
            return err('path 不能为空');
        const target = normalizePath(raw);
        if (this.isReadable(target))
            return ok('该路径已可读（工作空间或已授权目录）：' + target);
        if (!this.settings.allowReadRequests) {
            return err('已禁用「读取申请」。请用户在 设置 → 工具权限 里手动添加可读白名单目录，或打开该开关。');
        }
        if (!this.broker)
            return err('当前没有可用的授权交互（浏览器未连接）。请用户在设置里添加可读白名单目录。');
        if (!fs.existsSync(target))
            return err('路径不存在，无法授权: ' + target);
        const reason = asString(args.reason) || '';
        const granted = await this.broker.ask(target, reason, 'read', signal);
        if (!granted) {
            return err('用户拒绝了对该路径的读权限：' + target + '。不要反复重试，改为在正文说明需要用户手动放行。');
        }
        this.addReadGrant(target);
        return ok('已获得读权限（本会话有效，含子目录）：' + target +
            '。现在可以用 read_file / list_directory / find_files / search_files / view_image 读取它。', '已授权读取 ' + target);
    }
    /**
     * 让用户从几个候选里选一个（或自己填）。选项**登记后立即返回**（不阻塞本轮）：
     * 问题与候选展示在聊天输入框上方的选择面板里，用户点选后由服务端自动带着选择开启新一轮。
     * 没有界面可展示时明确告知模型改用正文提问，绝不让模型干等。
     */
    askUser(args) {
        const question = (asString(args.question) || '').trim();
        if (!question)
            return err('question 不能为空：请把要用户回答的问题写清楚');
        if (question.length > ASK_USER_MAX_QUESTION) {
            return err('question 太长（上限 ' + ASK_USER_MAX_QUESTION + ' 字符），请精简后重试');
        }
        const parsed = normalizeChoiceOptions(args.options);
        if (parsed.error)
            return err(parsed.error);
        const multiple = asBool(args.allow_multiple, false);
        const allowCustom = args.allow_custom === undefined ? true : asBool(args.allow_custom, true);
        const rawKeep = asInt(args.timeout_ms, ASK_USER_DEFAULT_TIMEOUT_MS);
        const keepMs = Math.min(ASK_USER_MAX_TIMEOUT_MS, Math.max(ASK_USER_MIN_TIMEOUT_MS, rawKeep));
        if (!this.choiceBroker) {
            return err('当前没有可用的界面来展示选项（浏览器未连接）。请直接在正文里把选项列给用户，不要反复重试。');
        }
        let answer;
        try {
            answer = this.choiceBroker.ask({ question, options: parsed.options, multiple, allowCustom, timeoutMs: keepMs });
        }
        catch (e) {
            return err('展示选项失败：' + (e instanceof Error ? e.message : String(e)));
        }
        if (answer.status !== 'pending') {
            // 兜底：非阻塞实现只回 pending；若外层将来改回「已经拿到答案」，这里也要如实回传。
            const picked = answer.selected.map((o) => o.label).filter((x) => !!x);
            const custom = (answer.custom || '').trim();
            const lines = [];
            if (picked.length > 0)
                lines.push('选项：' + picked.join('、'));
            if (custom)
                lines.push('用户补充：' + custom);
            if (lines.length === 0)
                return ok('用户没有选择任何选项。请按最稳妥的默认方案继续，或在正文里说明。');
            return ok('用户的选择结果——' + lines.join('；') + '\n请直接按这个选择继续，不要再追问同一个问题。', picked.length > 0 ? '已选择 ' + picked.join('、') : '用户填写了自定义内容');
        }
        const labels = parsed.options.map((o) => o.label).join(' / ');
        return ok('选项已登记：界面会在聊天输入框**上方**弹出选择面板（工具立即返回，不阻塞本轮运行）。\n' +
            '- 问题：' + question.slice(0, 80) + '\n' +
            '- 候选：' + labels + '（' + (multiple ? '可多选' : '单选') + (allowCustom ? '，也可自己填写' : '') +
            '；保留 ' + Math.round(keepMs / 60000) + ' 分钟）\n' +
            '现在请**立刻结束本轮**：不要重复调用 ask_user 问同一件事，也不要替用户做选择。' +
            '用户点选后会自动带着选择开启新一轮，你那时再继续执行。', '等待用户选择');
    }
    viewImage(args) {
        const rawPath = asString(args.path) || '';
        if (!rawPath.trim())
            return err('path 不能为空');
        const file = normalizePath(rawPath);
        if (!this.isReadable(file))
            return this.readDenied(file);
        if (!fs.existsSync(file))
            return err('文件不存在: ' + file);
        const ext = path.extname(file).toLowerCase();
        const mime = ext === '.png' ? 'image/png'
            : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
                : ext === '.webp' ? 'image/webp'
                    : ext === '.gif' ? 'image/gif' : '';
        if (!mime)
            return err('不支持的图片类型: ' + (ext || '(无扩展名)'));
        const st = fs.statSync(file);
        if (st.size > 8_000_000)
            return err('图片过大（>8MB）: ' + st.size + ' 字节');
        const b64 = fs.readFileSync(file).toString('base64');
        // 真实格式以魔数为准：扩展名与客户端声明都可能是错的，贴错标签会让服务商 400 掉整轮请求
        const realMime = sniffImageMime(b64) || mime;
        const deliverable = isDeliverableImage(b64);
        return {
            text: '已载入图片: ' + file + '（' + realMime + ', ' + st.size + ' 字节）'
                + (deliverable
                    ? '\n图像已随本条工具结果一起发送，可直接查看。'
                    : '\n注意：该格式（' + realMime + '）不被服务商支持（只接受 PNG/JPEG），图片**不会**随请求发送；'
                        + '如需分析画面，请先用其它方式把它转成 PNG 或 JPEG 再传入。'),
            images: [b64],
            isError: false,
            display: path.basename(file),
        };
    }
    async getEnvironment() {
        const lines = [];
        lines.push('工作空间: ' + this.settings.workspacePath);
        lines.push('工作记录: ' + this.record.recordPath + '（' + this.record.currentLength + '/' + formatCharLimit(this.record.limit) + ' 字符）');
        const envNotesNotice = notesCapacityNotice(this.notes.currentLength, this.notes.limit);
        lines.push('工作笔记: ' + this.notes.notesPath + '（' + this.notes.currentLength + '/' + formatCharLimit(this.notes.limit) + ' 字符）' + (envNotesNotice ? ' ⚠ ' + envNotesNotice.text : ''));
        lines.push('存档提示路径: ' + (this.settings.gameSavePath || '(未设置)'));
        lines.push('运行平台: ' + process.platform + ' · 原生桥接: ' + (this.native.available ? '可用' : '不可用'));
        lines.push('目标窗口: ' + (this.targetInfo
            ? 'PID=' + this.targetInfo.pid + ' ' + this.targetInfo.processName + ' ' + this.targetInfo.title
            : '未选择'));
        lines.push('OCR 语言: ' + this.settings.ocrLanguage);
        return ok(lines.join('\n'), '环境信息');
    }
    async wait(args, signal) {
        const ms = Math.min(10_000, Math.max(0, asInt(args.ms, 500)));
        await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, ms);
            const onAbort = () => {
                clearTimeout(timer);
                reject(new Error('已中断'));
            };
            if (signal.aborted)
                onAbort();
            else
                signal.addEventListener('abort', onAbort, { once: true });
        });
        return ok('已等待 ' + ms + ' 毫秒。');
    }
}
/** ask_user（让用户选选项）的参数边界：问题/选项长度与「选项保留时长」（不再阻塞等待） */
const ASK_USER_MAX_QUESTION = 2000;
const ASK_USER_MAX_LABEL = 120;
const ASK_USER_MAX_DESC = 300;
const ASK_USER_DEFAULT_TIMEOUT_MS = 1_800_000; // 30 分钟
const ASK_USER_MIN_TIMEOUT_MS = 600_000; // 10 分钟：太短会让面板秒级失效
const ASK_USER_MAX_TIMEOUT_MS = 86_400_000; // 24 小时
/** 把模型给的 options 归一成 {label, value?, description?} 列表，顺便做完所有校验 */
function normalizeChoiceOptions(raw) {
    if (!Array.isArray(raw)) {
        return { options: [], error: 'options 必须是数组：每项是一个选项（字符串，或 {label, description} 对象）' };
    }
    if (raw.length < 2) {
        return { options: [], error: 'options 至少要有 2 个候选（只有一种做法时不必问用户，直接做）' };
    }
    if (raw.length > 8) {
        return { options: [], error: 'options 最多 8 个，请合并或精简后再问' };
    }
    const options = [];
    const seen = new Set();
    for (const item of raw) {
        let label = '';
        let value;
        let description;
        if (typeof item === 'string') {
            label = item.trim();
        }
        else if (item && typeof item === 'object') {
            const o = item;
            label = (asString(o.label) || asString(o.text) || '').trim();
            value = (asString(o.value) || '').trim() || undefined;
            description = (asString(o.description) || '').trim() || undefined;
        }
        if (!label)
            return { options: [], error: 'options 里有空选项：每项都要有 label（显示给用户的文本）' };
        if (label.length > ASK_USER_MAX_LABEL) {
            return { options: [], error: '选项「' + label.slice(0, 20) + '…」太长（上限 ' + ASK_USER_MAX_LABEL + ' 字符）' };
        }
        const key = label.toLowerCase();
        if (seen.has(key))
            return { options: [], error: 'options 里有重复选项「' + label + '」，请合并重复项' };
        seen.add(key);
        const opt = { label };
        if (value)
            opt.value = value;
        if (description)
            opt.description = description.slice(0, ASK_USER_MAX_DESC);
        options.push(opt);
    }
    return { options };
}
function simpleGlob(pattern) {
    if (!pattern || pattern === '*')
        return () => true;
    const escaped = pattern.replace(/[.+^${\}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
    const re = new RegExp('^' + escaped + '$', 'i');
    return (name) => re.test(name);
}
export function buildToolCatalog(platform = process.platform) {
    const S = (description) => ({ type: 'string', description });
    const I = (description) => ({ type: 'integer', description });
    const B = (description) => ({ type: 'boolean', description });
    const tool = (name, description, props, required = []) => ({
        type: 'function',
        function: {
            name,
            description,
            parameters: { type: 'object', properties: props, required },
        },
    });
    const all = [
        tool('list_windows', '列出当前所有可见的顶层窗口（含 PID、进程名、标题、客户区尺寸）。用于定位目标应用窗口。', {}),
        tool('select_window', '选择并激活目标窗口。之后所有坐标都相对该窗口客户区；等价旧名 select_game_window。', {
            pid: I('目标进程 ID（推荐）'),
            title_contains: S('或在窗口标题中匹配的关键字'),
            activate: B('是否置于前台，默认 true；多会话并行时传 false 可避免抢焦点'),
        }),
        tool('get_window_info', '获取当前目标窗口的 PID、进程、标题、客户区尺寸与前台状态。', {}),
        tool('screenshot', '截取目标窗口画面并作为图像返回。坐标基准是客户区像素，截图可能被缩放仅供观察。操作后务必截图确认结果。', {
            max_width: I('截图最大宽度，默认 1600'),
        }),
        tool('screenshot_background', '后台截图：仅用 PrintWindow 抽取目标窗口自身画面，不激活窗口、不改前后台与叠放顺序；多会话并行时用它观察窗口，不会抢焦点，被其它窗口遮挡时也能拿到自己的内容。', {
            max_width: I('截图最大宽度，默认取设置值'),
            pid: I('可选：直接指定进程 PID（不激活、不改当前目标窗口）'),
            hwnd: S('可选：直接指定窗口句柄（见 list_windows）'),
            title_contains: S('可选：按标题关键字找窗口（不激活）'),
        }),
        tool('mouse_move', '把鼠标移动到目标窗口客户区坐标 (x,y)。', {
            x: I('客户区 X 像素'), y: I('客户区 Y 像素'),
        }, ['x', 'y']),
        tool('mouse_click', '在客户区坐标点击鼠标；不传坐标则在当前鼠标位置点击。', {
            x: I('客户区 X'), y: I('客户区 Y'),
            button: S('left / right / middle，默认 left'),
            count: I('点击次数 1-3'),
            hold_ms: I('按住毫秒数，默认 45'),
        }),
        tool('mouse_drag', '从客户区 (x1,y1) 拖拽到 (x2,y2)，用于拖动、框选等操作。', {
            x1: I('起点 X'), y1: I('起点 Y'), x2: I('终点 X'), y2: I('终点 Y'),
            button: S('left / right / middle'),
            steps: I('插值步数，默认 24'),
        }, ['x1', 'y1', 'x2', 'y2']),
        tool('long_press', '在坐标处按住不放（长按），用于触发长按菜单、进入编辑态、长按后拖动等。安卓走系统长按动作、命中不到控件才用真实手势；桌面等价于按住左键 duration_ms。', {
            x: I('X 坐标'), y: I('Y 坐标'),
            duration_ms: I('按住毫秒数，默认 800（400~5000）'),
        }, ['x', 'y']),
        tool('scroll', '滚动鼠标滚轮，可指定客户区位置。', {
            x: I('客户区 X（可选）'), y: I('客户区 Y（可选）'),
            delta: I('滚轮格数，正数向上/向右'),
            horizontal: B('是否水平滚动'),
        }, ['delta']),
        tool('key_press', '发送按键组合，如 enter、esc、ctrl+shift+a、alt+f4、space。用于快捷键与菜单操作。', {
            keys: S('按键组合，例如 ctrl+alt+1'),
            hold_ms: I('按住时长（毫秒），用于蓄力/持续移动；0 表示快速点按'),
        }, ['keys']),
        tool('key_down', '按下并保持一组按键（不释放），用于需要持续按住的操作；必须稍后用 key_up 释放。', {
            keys: S('按键组合，例如 w 或 shift+w'),
        }, ['keys']),
        tool('key_up', '释放由 key_down 按下的按键。', {
            keys: S('按键组合，与 key_down 相同'),
        }, ['keys']),
        tool('type_text', '输入一段文本（支持中文，使用 Unicode 注入，不是剪贴板）。', {
            text: S('要输入的文本'),
            interval_ms: I('字符间隔毫秒'),
        }, ['text']),
        tool('ocr', '对当前窗口或指定客户区区域做 OCR，返回文本及其客户区坐标。读取任务、对话、UI 文本时使用。', {
            x: I('区域左上 X（默认全窗口）'), y: I('区域左上 Y'),
            width: I('区域宽'), height: I('区域高'),
            language: S('OCR 语言，如 zh-Hans、en-US'),
        }),
        tool('ui_snapshot', '（Android 专属）读取当前界面的控件树：每个节点的文字、控件类型、是否可点击/可输入/可滚动，以及屏幕像素 bounds 与可点击中心点。手机上「看界面/找按钮/算点击坐标」优先用它，比 OCR 准（文字与坐标由系统提供）。', {
            max_nodes: I('最多返回多少个节点，默认 200（上限 400）'),
            only_clickable: B('只看可点击的控件'),
        }),
        tool('adb_shell', '（Android 专属）通过 adb 协议在手机上执行一条 shell：input tap/swipe/text/keyevent、screencap、uiautomator dump、dumpsys、logcat 等都走这里，返回 stdout+stderr。需要 adbd 已在 127.0.0.1:5555 监听且已授权；通道未通时改用无障碍工具（ui_snapshot / mouse_click）。', {
            command: S('要执行的 shell 命令，例如 input keyevent KEYCODE_HOME'),
            timeout_ms: I('超时毫秒，默认 15000（上限 120000）'),
        }, ['command']),
        tool('app_list', '（Android 专属）列出手机里可启动的应用（名称 + 包名），可按关键字过滤。启动 App 前先用它拿准确包名，不要凭记忆猜包名。', {
            filter: S('关键字（匹配应用名称或包名，大小写不敏感；留空列出全部）'),
            max: I('最多返回多少个，默认 40（上限 200）'),
        }),
        tool('read_file', '读取本机任意文件（只读）。文本返回内容；单次最多 max_bytes 字节（默认 262144，上限 1048576），超出时返回前一段并在末尾给出剩余字节与续读用的 offset，按提示继续调用即可读完大文件；二进制/存档可设 as_base64=true 读取原始字节。', {
            path: S('文件绝对路径'),
            max_bytes: I('单次最多读取字节数，默认 262144，上限 1048576'),
            offset: I('起始字节偏移，默认 0；大文件按上次返回的 offset 续读'),
            as_base64: B('是否以 Base64 返回'),
        }, ['path']),
        tool('list_directory', '列出目录内容（只读，可访问任意目录）。', {
            path: S('目录路径，默认工作空间'),
            pattern: S('文件通配符，默认 *'),
        }),
        tool('find_files', '在指定目录递归查找文件（只读），用于定位配置、日志、产物等文件。', {
            root: S('搜索根目录，默认工作空间'),
            pattern: S('通配符，如 *.json、*.log、config*'),
            max_results: I('最多结果数，默认 60'),
        }),
        tool('write_file', '在工作空间内新建或覆盖文件（仅工作空间允许写入）。', {
            path: S('工作空间内的绝对路径'),
            content: S('完整文本内容'),
        }, ['path', 'content']),
        tool('delete_path', '删除工作空间内的文件/目录（移入工作空间 .trash 回收站）。默认直接移入回收站、不打扰用户；若设置里勾选了“删除前需用户确认”，每次删除都会在对话里弹卡片等你确认。任何绕过本工具的删除命令都会被拒绝。', {
            path: S('工作空间内的绝对路径'),
        }, ['path']),
        tool('update_work_record', '整份覆盖更新工作记录 Markdown。必须包含：任务目标、任务计划、当前进度、关键环境、已改动文件、待办、决策与风险。任务开头先写「任务计划」（`- [ ] P1 …` 步骤清单），之后每完成一步把该步改成 `- [x]` 并同步当前进度。不要追加历史，只写当前最新状态。「## 决策与风险」里每条风险写成「触发条件 → 动作 → 验收标准」，写不出验收标准的就不算记完，改写成「## 待办」里的任务。', {
            content: S('完整的新 Markdown 内容（整份替换旧文件）'),
        }, ['content']),
        tool('read_work_record', '读取当前工作记录 Markdown。', {}),
        tool('update_work_notes', '整份覆盖更新长期工作笔记 Markdown。笔记保存跨任务稳定知识（环境约定、命令、项目结构、坑与解法），不是逐轮流水；超过设置里的「工作笔记字数上限」会被拒绝（上限设为 0 表示不限）。', {
            content: S('完整的新笔记 Markdown（整份替换旧文件）'),
        }, ['content']),
        tool('append_work_notes', '向长期工作笔记追加新知识。适合记录刚确认的环境约定、可用命令、坑与解法；超过设置里的「工作笔记字数上限」时先整理压缩（上限设为 0 表示不限）。', {
            content: S('要追加的 Markdown 片段'),
        }, ['content']),
        tool('read_work_notes', '读取当前长期工作笔记 Markdown 与已用字符数。', {}),
        tool('rename_session', '给当前会话起一个简短名称（6~16 字，概括这次任务，不带标点/日期）。在任务收尾、输出 [[DONE]] 之前调用一次；新建会话不再向用户索要标题，命名由你负责。', {
            title: S('新的会话名称，例如 修复命令行后台执行'),
        }, ['title']),
        tool('search_sessions', '跨会话检索历史对话（只读，不改动任何数据）：用于翻看过往会话里是怎么做的、做对比。关键词按空格拆分，需**全部命中**才计入；大小写不敏感、中文按子串匹配。scope=chat（默认）只搜会话标题与对话正文，scope=all 时连工具输出与工作记录/笔记一起搜（适合查「当时到底跑了什么命令」）。返回按会话分组，每组带命中片段。', {
            query: S('检索关键词，多个词用空格分隔（AND 语义），例如 构建 失败'),
            scope: { type: 'string', enum: ['chat', 'all'], description: 'chat=标题+对话正文（默认）；all=再加工具产物与工作记录/笔记' },
            limit: I('最多返回多少个会话分组，默认 8，最大 20'),
        }, ['query']),
        tool('global_tips', '全局技巧库（跨会话共享的长期工具技巧）：action=add 写入（自动脱敏，含项目/路径/密钥等专有信息会被拒绝）、use 记录一次利用频次、list 查看、remove 删除。只写通用工具技巧，不写项目信息。容量超限时按利用频次从低到高自动清除。', {
            action: { type: 'string', enum: ['add', 'use', 'list', 'remove'], description: '要执行的操作' },
            text: S('add 时的技巧正文（一两句话，只含通用工具经验）'),
            id: S('use/remove 时的条目 id，如 t3'),
            ids: { type: 'array', items: { type: 'string' }, description: 'use 时批量传入的条目 id 列表' },
            times: I('use 时累加的频次，默认 1'),
        }, ['action']),
        tool('spawn_sub_session', '发布一个**异步子会话**执行并行的子任务：立刻返回，不必等待它完成，你可以继续做自己的部分；子会话的进度会以 system 项实时回传，需要汇总时用 sub_session_status。子会话有独立工作记录，工作笔记与父会话共享且只读，全局技巧库只能 list/use。只允许一层（子会话不能再发布子会话）；游戏操作与对话场景不支持子会话。', {
            title: S('子任务名称（6~16 字），会显示在左侧会话列表的二级子项里'),
            prompt: S('子任务的完整说明：交付物、范围边界、验收标准、必须沿用的风格/口径'),
        }, ['prompt']),
        tool('sub_session_status', '查询当前会话的子会话进度（运行中/已停止、状态、轮次、最近一条输出）。只读，不改变子会话状态。', {
            session_id: S('可选：只看某个子会话，留空则列出全部'),
        }),
        tool('set_scene', '切换工具场景：不同场景注入不同的工具用法指引（推荐工具链 / 操作要点 / 常见失效），并按场景增强工具描述。任务性质变化时调用一次即可；不传 scene 时返回当前场景与可选值。', {
            scene: { type: 'string', enum: SCENES.map((x) => x.id), description: '场景 id（' + SCENES.map((x) => x.id + '=' + x.label).join('、') + '）' },
        }),
        tool('get_environment', '获取工作空间、记录路径、存档提示、屏幕尺寸与目标窗口信息。', {}),
        tool('wait', '等待指定毫秒（最多 10 秒），用于等界面加载、动画或任务完成。', {
            ms: I('毫秒，0-10000'),
        }, ['ms']),
        tool('exec_command', '在工作空间（或指定目录）执行一条命令：Windows 用 PowerShell，Linux/macOS 用 /bin/sh -lc（bash 语法可写，PowerShell 语法不可用）。默认同步等待，返回退出码 + stdout + stderr。长任务建议不要死等：background=true 立即拿回任务 ID，或用 wait_ms 限时等待（到期自动转后台且不中断执行），随后用 exec_output 取增量输出、exec_kill 终止。', {
            command: S('要执行的命令，例如 npm run build 或 Get-ChildItem'),
            cwd: S('工作目录（默认工作空间）'),
            timeout_ms: I('超时毫秒，默认取设置里的 shell 超时（后台任务默认至少 10 分钟，上限 30 分钟）'),
            background: B('true 则立刻返回任务 ID、命令在后台继续跑，之后用 exec_output 查看输出；默认 false'),
            wait_ms: I('最多等待多少毫秒：到期仍未结束就转入后台并返回任务 ID（不终止进程）；默认 0 = 一直等到结束'),
        }, ['command']),
        tool('exec_output', '查看后台命令任务的状态与输出。不带 job_id 时列出所有后台任务；带 job_id 返回退出码与“新增”输出（已返回过的不会重复），可用 wait_ms 最多再等一会儿。', {
            job_id: S('exec_command 返回的任务 ID，如 exec-1；省略则列出全部任务'),
            wait_ms: I('最多等待多少毫秒等任务产出新输出，默认 0 = 立即返回当前状态'),
        }),
        tool('exec_kill', '终止后台命令任务（连同整棵子进程树）。', {
            job_id: S('要终止的任务 ID'),
        }, ['job_id']),
        tool('web_fetch', '抓取一个 http/https 网页或接口，HTML 会转成纯文本返回。用于查资料、读文档。', {
            url: S('完整 URL'),
            max_chars: I('最多返回字符数，默认 60000'),
        }, ['url']),
        tool('edit_file', '在工作空间内对文件做精确片段替换（默认要求片段唯一）。比整份重写更安全，适合改代码。', {
            path: S('工作空间内的绝对路径'),
            old_text: S('要替换的原始片段（需与文件内容完全一致，含缩进）'),
            new_text: S('替换后的新内容'),
            replace_all: B('是否替换全部匹配，默认 false'),
        }, ['path', 'old_text', 'new_text']),
        tool('apply_patch', '一次提交多组精确替换修改同一个文件；任一组失败会保留已成功的部分并报错。', {
            path: S('工作空间内的绝对路径'),
            edits: { type: 'array', description: '替换列表，元素为 {old_text, new_text, replace_all?}', items: { type: 'object' } },
        }, ['path', 'edits']),
        tool('changed_backup', '文件改动备份管理：list 列出现有备份、restore 回滚到指定备份、clear 立即清空。改动文件（write_file 覆盖 / edit_file / apply_patch）前会自动把原文件备份到 <工作空间>/changed_backup，文件名 = 原文件名__时间戳.bak；任务彻底结束时自动清空。', {
            action: { type: 'string', enum: ['list', 'restore', 'clear'], description: 'list 列出 / restore 回滚 / clear 清空' },
            id: S('restore 时的备份文件名（见 list 输出）'),
        }, ['action']),
        tool('search_files', '在目录里按正则搜索文件内容（默认工作空间，自动跳过 node_modules/.git/dist）。返回 文件:行:内容。', {
            pattern: S('正则表达式'),
            root: S('搜索根目录，默认工作空间'),
            file_pattern: S('文件名通配符，如 *.ts，默认 *'),
            case_sensitive: B('是否区分大小写，默认 false'),
            max_results: I('最多结果条数，默认 80'),
            max_file_bytes: I('单个文件最大读取字节，默认 512000'),
        }, ['pattern']),
        tool('clipboard_read', '读取 Windows 剪贴板文本。', {}),
        tool('clipboard_write', '把文本写入 Windows 剪贴板。', {
            text: S('要写入的文本'),
        }, ['text']),
        tool('launch_app', '启动程序、打开文档或 URL（Start-Process）。受设置中的“允许启动程序”开关控制。参数 args 按单个字符串透传，不做拆分。', {
            target: S('可执行文件路径、文档路径或 URL'),
            args: S('命令行参数（可选）'),
            cwd: S('工作目录（可选）'),
        }, ['target']),
        tool('start_program', 'Windows 专用：启动程序并返回 PID（Start-Process -PassThru）。与 launch_app 的区别：args 逐项传（含空格的自动加引号）、返回 PID 便于后续查/终止，wait=true 时等它结束并返回退出码。受“允许启动程序”开关控制。', {
            target: S('可执行文件路径或文档路径（不接受 URL，开网址用 launch_app）'),
            args: { type: 'array', description: '参数数组（逐项传，如 ["--port","7800"]）；也可传单个字符串', items: { type: 'string' } },
            cwd: S('工作目录（默认工作空间）'),
            wait: B('true 则等它结束并返回退出码（默认 false，启动后立即返回 PID）'),
            timeout_ms: I('超时毫秒（默认：不等待时 60 秒，wait=true 时 5 分钟）'),
        }, ['target']),
        tool('powershell', 'Windows 专用：执行一段多行 PowerShell 脚本。脚本原样写到临时 .ps1（UTF-8 带 BOM）用 -File 执行，不需要像 exec_command 那样处理引号转义；已内置 UTF-8 输出、原生命令退出码透传，并提供 Write-Utf8File（无 BOM UTF-8 写文件）helper。输出若被检测为乱码（编码错位），工具会自动改用 UTF-16LE / GBK 重解码原始字节，必要时按系统 OEM 控制台编码重跑一次，并在结果末注明所用方案。受“允许执行命令”开关控制。', {
            script: S('PowerShell 脚本正文，可多行；可用参数变量 $args'),
            args: { type: 'array', description: '传给脚本的参数（逐项，脚本里用 $args[0] 取）；也可传单个字符串', items: { type: 'string' } },
            cwd: S('工作目录（默认工作空间）'),
            timeout_ms: I('超时毫秒，默认取设置里的 shell 超时'),
        }, ['script']),
        tool('process_list', '列出进程（默认只列有主窗口的进程），可按名称或窗口标题过滤。', {
            filter: S('过滤关键字（进程名或窗口标题）'),
        }),
        tool('view_image', '读取本机图片文件（png/jpg/webp/gif）并作为图像返回，用于看截图、图标、素材。', {
            path: S('图片绝对路径'),
        }, ['path']),
        tool('request_write_access', '申请工作空间外的可写目录。用户在对话中确认一次后，本会话内该目录（含子目录）即可写。仅当确实需要改动工作空间外的文件时调用一次，不要反复申请。', {
            path: S('需要写入的目录或文件绝对路径'),
            reason: S('为什么需要写这个目录（给用户看的一句话）'),
        }, ['path']),
        tool('request_read_access', '申请工作空间外的可读路径（仅在「读取申请（严格模式）」开启时有效）。用户在对话中确认一次后，本会话内该路径（含子目录）即可读。仅在读取被拒时调用一次，不要反复申请。', {
            path: S('需要读取的目录或文件绝对路径'),
            reason: S('为什么需要读这个路径（给用户看的一句话）'),
        }, ['path']),
        tool('ask_user', '让用户在界面上从若干选项里点选一个（或自己填写）：问题与候选会弹到聊天输入框上方的选择面板，工具**立即返回**（不阻塞本轮），用户点选后服务端自动带着选择开启新一轮。只在确实需要用户拍板时用（方案取舍、口径不明、只有用户知道的信息）；能用默认值或常识推断出来的不要问，也不要把整段长文本当选项。调用后就结束本轮，不要重复问同一件事。', {
            question: S('要用户回答的问题，一行说清在选什么'),
            options: {
                type: 'array',
                items: { type: 'string' },
                description: '2~8 个候选，每项一句短标签；也可写成 {label, description} 对象补一句说明',
            },
            allow_multiple: { type: 'boolean', description: '是否允许多选，默认 false（单选）' },
            allow_custom: { type: 'boolean', description: '是否允许用户自己填写其他内容，默认 true' },
            timeout_ms: I('选项保留时长（毫秒），默认 1800000（30 分钟），有效范围 600000~86400000；过期后面板自动失效'),
        }, ['question', 'options']),
        tool('office_doc', '办公协同：共享文档（工作空间 office/docs 下的 Markdown，可直接打开与转交）。action=list 列文档 / read 读正文 / write 新建或覆盖（可按模板生成骨架） / append 追加。覆盖已有文档必须显式 overwrite=true，原件会先留底到 office/docs/.history。', {
            action: { type: 'string', enum: ['list', 'read', 'write', 'append'], description: 'list 列文档 / read 读正文 / write 新建或覆盖 / append 追加' },
            name: S('文档名（不含扩展名），如 2026-11-21-周会纪要'),
            kind: { type: 'string', enum: [...DOC_KINDS], description: '模板：meeting 会议纪要 / weekly 周报 / mail 邮件草稿 / todo 清单 / general 普通文档' },
            content: S('正文（Markdown）；write 时留空则按 kind 生成带骨架的模板'),
            overwrite: B('覆盖已有文档时必须为 true（默认 false，已存在会报错）'),
            max_chars: I('read 时最多返回字符数，默认 20000'),
        }, ['action']),
        tool('office_todo', '办公协同：待办看板（工作空间 office/todos.json）。action=list 查看（按状态分组、单列逾期） / add 新增 / update 改负责人与截止时间与状态 / remove 删除。', {
            action: { type: 'string', enum: ['list', 'add', 'update', 'remove'], description: 'list 列表 / add 新增 / update 修改 / remove 删除' },
            id: S('待办编号（list 输出里的 [t1] 这类标记），update / remove 必填'),
            title: S('事项（add 必填）'),
            owner: S('负责人（可空表示未定）'),
            due: S('截止日期 YYYY-MM-DD（可空表示未定）'),
            status: { type: 'string', enum: [...TODO_STATUSES], description: 'todo 待开始 / doing 进行中 / blocked 阻塞 / done 已完成' },
            note: S('备注（可空）'),
        }, ['action']),
    ];
    return applyPlatformProfile(all, platform);
}
/** 安卓专有工具：Windows 清单里应移除（在桌面上调用只会报错）。 */
const ANDROID_ONLY_TOOLS = new Set(['ui_snapshot', 'adb_shell', 'app_list']);
/** 仅桌面可用工具：安卓清单里应移除（安卓没有本地 OCR、剪贴板桥仅 Windows）。 */
const WINDOWS_ONLY_TOOLS = new Set(['clipboard_read', 'clipboard_write', 'ocr', 'powershell', 'start_program']);
/**
 * 安卓上语义与桌面不同工具的「描述覆盖」：桌面是窗口/客户区/悬停/PrintWindow/OCR，
 * 手机是整屏像素/点按(tap)/滑动(swipe)/无悬停/无本地 OCR。未列出的工具沿用原描述。
 * Windows 上不生效（保持原描述逐字不变）。
 */
const ANDROID_TOOL_DESC = {
    list_windows: '列出手上设备当前可见的界面。安卓同一时刻只有一块屏幕，故只返回一个虚拟「屏幕」条目（hwnd=screen，含屏幕像素尺寸、前台包名与是否在前台）。',
    select_window: '选定「目标屏幕」并读取其像素尺寸（安卓只有一块屏，activate 无意义）。选好后鼠标/触摸坐标一律相对整块屏幕像素，左上角为 0,0。',
    get_window_info: '获取当前目标屏幕的像素尺寸、前台包名与就绪状态。',
    screenshot: '截取当前手机屏幕并作为图像返回。坐标基准是**屏幕像素**（左上 0,0），截图可能被缩放仅供观察。操作后务必截图确认结果。安卓端本工具不参与重复调用熔断，同参数连续截图不会被拦，可放心用「点一下 → 截一张」的节奏观察变化。',
    screenshot_background: '截取当前手机屏幕（安卓无「后台渲染 / PrintWindow」概念，截到的就是此刻屏幕，不会激活或改变任何界面）。多会话并行时用它观察屏幕最省事。',
    mouse_move: '安卓没有鼠标悬停：本工具是空操作、直接成功。要点击请直接用 mouse_click 给坐标。',
    mouse_click: '在屏幕像素坐标 (x,y) 点一下（等价 tap）。手机没有「当前鼠标位置」，必须给 x/y。需要长按请用 long_press（hold_ms≥400 会改走长按通道，但语义不直观）。',
    long_press: '在屏幕像素坐标 (x,y) 长按（按住不放），用于触发长按菜单 / 进入编辑态 / 长按后拖动。安卓先走无障碍的长按动作（ACTION_LONG_CLICK），命中不到可长按的控件时退回真实手势按住 duration_ms；比 mouse_click 的 hold_ms 可靠，长按一律用它。',
    mouse_drag: '从屏幕 (x1,y1) 滑到 (x2,y2)（等价 swipe），用于滚动列表、拖动等手势。',
    scroll: '在屏幕指定坐标处滚动（等价竖直滑动手势）。',
    key_press: '发送系统按键：back / home / recents 等（安卓只支持有限按键，不支持桌面组合键）。',
    key_down: '按住某个系统按键（安卓支持有限，一般直接用 key_press 点按）。',
    key_up: '释放之前按住过的系统按键。',
    type_text: '向当前焦点输入框输入文本。手机上的可靠打法：ui_snapshot 找输入框 → mouse_click 点它的中心聚焦 → type_text；返回值会写明实际写入通道（set-text / 全选粘贴 / 输入法提交）。**Notesnook 这类 WebView 富文本正文只认输入法通道**（无障碍直写会被吞字）：需要用户已把「ContinuousAgent 输入法」设为当前输入法（App 初始化页「输入法」一行）。写失败时按返回的提示做，不要改用 adb_shell 的 input text（它不支持中文）；写完应当回读确认。',
    launch_app: '启动手机上的应用：target 传**包名**（如 com.streetwriters.notesnook）或**应用名称**（如 Notesnook，会模糊匹配；命中多个会返回候选让你改用包名）。手机没有可执行文件路径概念，也不能直接开网址（网页内容用 web_fetch）。启动后用 ui_snapshot 确认界面。',
    app_list: '（Android 专属）列出手机里可启动的应用（名称 + 包名），可按关键字过滤。启动前先用它取准确包名，别猜。',
    process_list: '列出手机正在运行的进程（PID + 进程名），可按名称过滤。手机没有「主窗口标题」，不要按标题过滤。',
};
/**
 * 按平台裁剪工具清单并可选覆盖描述：
 * - 安卓：移除 Windows 专有工具，套用手机语义描述；
 * - 非安卓（Windows/Linux/macOS）：移除安卓专有工具，描述原样不动（零退化）。
 */
function applyPlatformProfile(tools, platform) {
    const isAndroid = platform === 'android';
    const out = [];
    for (const t of tools) {
        const name = t.function.name;
        if (isAndroid) {
            if (WINDOWS_ONLY_TOOLS.has(name))
                continue;
            const override = ANDROID_TOOL_DESC[name];
            out.push(override ? { type: t.type, function: { ...t.function, description: override } } : t);
        }
        else {
            if (ANDROID_ONLY_TOOLS.has(name))
                continue;
            out.push(t);
        }
    }
    return out;
}
/** 审计卡片上展示参数用：任何序列化失败都不抛。 */
function safeJson(value) {
    try {
        return JSON.stringify(value);
    }
    catch {
        return '(参数无法序列化)';
    }
}
//# sourceMappingURL=tools.js.map