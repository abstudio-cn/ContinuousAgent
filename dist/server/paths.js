import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
/** 数据目录（设置、会话、日志）。默认 %APPDATA%\\ContinuousAgent，可用 CONTINUOUS_AGENT_DATA_DIR（兼容 GAMEAGENT_DATA_DIR）覆盖。 */
export function dataDir() {
    const custom = process.env.CONTINUOUS_AGENT_DATA_DIR || process.env.GAMEAGENT_DATA_DIR;
    const dir = custom && custom.trim()
        ? path.resolve(custom.trim())
        : path.join(process.env.APPDATA || path.join(os.homedir(), '.config'), 'ContinuousAgent');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}
/** 旧版（GameAgent Web）数据目录：仅用于一次性迁移设置。 */
export function legacyDataDir() {
    return path.join(process.env.APPDATA || path.join(os.homedir(), '.config'), 'GameAgentWeb');
}
export function settingsPath() {
    return path.join(dataDir(), 'settings.json');
}
export function defaultWorkspace() {
    return path.join(os.homedir(), 'Documents', 'ContinuousAgentWorkspace');
}
/** 展开 %VAR% 与开头的 ~，并转成绝对路径。 */
export function normalizePath(input) {
    if (!input)
        return '';
    let p = input.trim().replace(/^"(.*)"$/, '$1');
    if (p.startsWith('~')) {
        const rest = p.slice(1).replace(/^[\\/]+/, '');
        p = path.join(os.homedir(), rest);
    }
    p = p.replace(/%([^%]+)%/g, (m, name) => process.env[name] ?? m);
    return path.resolve(p);
}
function canonical(p) {
    try {
        return fs.realpathSync.native(p);
    }
    catch {
        return path.resolve(p);
    }
}
/**
 * 把路径归一到「真实位置」：自身存在则 realpath；不存在则向上找最近的已存在祖先做
 * realpath，再把剩余各级拼回去。
 * 必要性：Android 上 /data/user/0 与 /data/data 指向同一目录（符号链接），只对一侧做
 * realpath 会让前缀比较必然失败，表现为「工作记录路径不在工作空间内」这类误判。
 */
function realPathish(p) {
    const abs = path.resolve(p);
    if (fs.existsSync(abs))
        return canonical(abs);
    const tail = [];
    let probe = abs;
    for (let i = 0; i < 64; i++) {
        const parent = path.dirname(probe);
        if (parent === probe)
            break;
        tail.unshift(path.basename(probe));
        probe = parent;
        if (fs.existsSync(probe))
            return path.join(canonical(probe), ...tail);
    }
    return abs;
}
/**
 * 目标是否位于工作空间内。判定前把两侧都归一到真实位置（符号链接/联接点同一化），
 * 既防止通过链接逃逸出工作空间，也避免同一目录的不同写法被误判为不同。
 */
export function isInsideWorkspace(target, workspace) {
    if (!workspace || !workspace.trim())
        return false;
    try {
        const norm = (s) => process.platform === 'win32' ? s.toLowerCase() : s;
        const wsNorm = norm(realPathish(workspace));
        const fullNorm = norm(realPathish(target));
        if (fullNorm === wsNorm)
            return true;
        return fullNorm.startsWith(wsNorm.endsWith(path.sep) ? wsNorm : wsNorm + path.sep);
    }
    catch {
        return false;
    }
}
export function ensureDir(p) {
    fs.mkdirSync(p, { recursive: true });
}
export function pad2(n) {
    return n < 10 ? '0' + n : String(n);
}
export function stamp(d = new Date()) {
    return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}_${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}
export function timeLabel(d = new Date()) {
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}
//# sourceMappingURL=paths.js.map