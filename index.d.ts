import { EventEmitter } from 'node:events';

export interface Logger {
    level: string;
    debug(...args: unknown[]): void;
    info(...args: unknown[]): void;
    warn(...args: unknown[]): void;
    error(...args: unknown[]): void;
    scope(name: string): Logger;
    close(): Promise<void>;
}

export interface ServiceConfig {
    /** 完整命令行（不提供 args 时经 shell 执行），或配合 args 使用的可执行文件名 */
    command: string;
    /** 显式 argv（直接 exec，不经过 shell）。传 null 或省略则把 command 当作完整命令行交给 shell */
    args?: string[] | null;
    /** 工作目录，默认是配置文件的 rootDir */
    cwd?: string;
    env?: Record<string, string | number | boolean>;
}

export type ServiceInput = string | ServiceConfig;

export interface HealthConfig {
    enabled?: boolean;
    /** 健康检查路径，默认 "/" */
    path?: string;
    intervalMs?: number;
    initialDelayMs?: number;
    timeoutMs?: number;
    maxFailures?: number;
    /** null/省略 = 任何 < 500 的 HTTP 响应都算成功 */
    okStatuses?: number[] | null;
}

export interface RedisConfig extends Omit<ServiceConfig, 'command'> {
    enabled?: boolean;
    command?: string;
    port?: number;
    /** Redis 数据目录（默认 .tunnel-deploy/redis） */
    dir?: string;
    waitForReady?: boolean;
}

export interface TunnelConfig extends Omit<ServiceConfig, 'command'> {
    enabled?: boolean;
    command?: string;
    /** 本地服务地址，例如 http://localhost:3000；默认 http://localhost:3000 或 $PORT */
    target?: string;
    metricsPort?: number;
    protocol?: string;
    health?: HealthConfig | false;
}

export interface GitConfig {
    enabled?: boolean;
    cwd?: string;
    remote?: string;
    branch?: string | null;
    message?: string;
    maxAttempts?: number;
    retryDelayMs?: number;
    timeoutMs?: number;
    /** false = 推送失败只记录日志，不关闭服务栈（默认 true，即关闭） */
    required?: boolean;
}

export interface RestartConfig {
    windowMs?: number;
    delayMs?: number;
    max?: number | Partial<Record<'redis' | 'worker' | 'server' | 'cloudflared', number>>;
}

export interface LogConfig {
    file?: string | false | null;
    console?: boolean;
    level?: 'debug' | 'info' | 'warn' | 'error';
}

/** tunnel-deploy.config.js 里导出的配置 */
export interface DeployConfig {
    name?: string;
    cwd?: string;
    env?: Record<string, string | number | boolean>;
    server: ServiceInput;
    worker?: ServiceInput | false | null;
    redis?: RedisConfig | boolean | null;
    tunnel?: TunnelConfig | boolean | null;
    git?: GitConfig | boolean | null;
    /** 公网地址写入的文件（默认 url.txt） */
    urlFile?: string;
    restart?: RestartConfig;
    readyTimeoutMs?: number;
    shutdownTimeoutMs?: number;
    log?: LogConfig | false;
}

export interface ResolvedService {
    command: string;
    args: string[] | null;
    cwd: string;
    env: Record<string, string>;
}

export interface ResolvedConfig {
    name: string;
    rootDir: string;
    server: ResolvedService & { readyHost: string; readyPort: number | null; waitForReady: boolean };
    worker: ResolvedService | null;
    redis: (ResolvedService & { port: number; dataDir: string; waitForReady: boolean }) | null;
    tunnel: (ResolvedService & {
        target: string;
        metricsPort: number;
        protocol: string;
        localTarget: { host: string; port: number } | null;
        health: Required<Omit<HealthConfig, 'okStatuses'>> & { okStatuses: number[] | null } | { enabled: false };
    }) | null;
    git: {
        cwd: string;
        remote: string;
        branch: string | null;
        message: string;
        maxAttempts: number;
        retryDelayMs: number;
        timeoutMs: number;
        required: boolean;
    } | null;
    urlFile: string;
    restart: {
        windowMs: number;
        delayMs: number;
        max: Record<'redis' | 'worker' | 'server' | 'cloudflared', number>;
    };
    readyTimeoutMs: number;
    shutdownTimeoutMs: number;
    env: Record<string, string>;
    log: { file: string | null; console: boolean; level: string };
    configFile: string | null;
}

export interface DeploySupervisorOptions {
    logger?: Logger;
    fetch?: typeof fetch;
    spawn?: typeof import('node:child_process').spawn;
}

export interface PublishResult {
    ok: boolean;
    attempts: number;
    error?: string;
    committed?: boolean;
    branch?: string;
    remote?: string;
    file?: string;
    commit?: string;
}

export declare class ConfigError extends Error {}

export declare class DeploySupervisor extends EventEmitter {
    constructor(config: ResolvedConfig, options?: DeploySupervisorOptions);
    readonly config: ResolvedConfig;
    readonly logger: Logger;
    readonly stopping: boolean;
    readonly publicUrl: string | null;
    start(): Promise<void>;
    stop(reason?: string, code?: number): Promise<{ reason: string; code: number }>;
    on(event: 'starting' | 'started', listener: () => void): this;
    on(event: 'url' | 'url:found' | 'unhealthy', listener: (url: string) => void): this;
    on(event: 'stopped', listener: (info: { reason: string; code: number }) => void): this;
    on(event: string | symbol, listener: (...args: any[]) => void): this;
}

export declare function loadConfig(options?: {
    cwd?: string;
    configFile?: string;
    env?: Record<string, string | undefined>;
}): Promise<ResolvedConfig>;

export declare function resolveConfig(
    raw: DeployConfig,
    options?: { baseDir?: string; env?: Record<string, string | undefined>; configFile?: string },
): ResolvedConfig;

export declare function findConfigFile(options?: {
    cwd?: string;
    configFile?: string;
    env?: Record<string, string | undefined>;
}): string | null;

export declare function createLogger(options?: {
    file?: string | null;
    console?: boolean;
    level?: 'debug' | 'info' | 'warn' | 'error';
}): Logger;

export declare function createHealthMonitor(options: {
    baseUrl: string;
    path?: string;
    intervalMs?: number;
    initialDelayMs?: number;
    timeoutMs?: number;
    maxFailures?: number;
    okStatuses?: number[] | null;
    fetchImpl?: typeof fetch;
    log?: Logger | null;
    onUnhealthy?: (info: { url: string; failures: number; detail: string }) => void;
}): {
    url: string;
    start(): void;
    stop(): void;
    checkOnce(): Promise<{ ok?: boolean; detail?: string; failures?: number; skipped?: boolean }>;
    readonly failures: number;
    readonly stopped: boolean;
};

export declare function publishUrlFile(options: {
    file: string;
    git: NonNullable<ResolvedConfig['git']>;
    log?: Logger | null;
    shouldStop?: () => boolean;
    runGit?: (args: string[], options?: { timeoutMs?: number }) => Promise<{ code: number; stdout: string; stderr: string }>;
    sleep?: (ms: number) => Promise<void>;
}): Promise<PublishResult>;

export declare function publishOnce(options: {
    file: string;
    git: NonNullable<ResolvedConfig['git']>;
    runGit: (args: string[], options?: { timeoutMs?: number }) => Promise<{ code: number; stdout: string; stderr: string }>;
}): Promise<PublishResult>;

export declare function createGitRunner(options: {
    cwd: string;
    timeoutMs?: number;
    env?: Record<string, string>;
}): (args: string[], options?: { timeoutMs?: number }) => Promise<{ code: number; stdout: string; stderr: string }>;

export declare function extractTunnelUrl(text: string): string | null;
export declare function stripAnsi(text: string): string;

export declare function writeUrlFile(file: string, url: string): void;
export declare function waitForPort(
    port: number,
    options?: { host?: string; timeoutMs?: number; intervalMs?: number; isStopped?: () => boolean },
): Promise<'ready' | 'timeout' | 'stopped'>;
export declare function canConnect(host: string, port: number, timeoutMs?: number): Promise<boolean>;
export declare function delay(ms: number): Promise<void>;

export declare const version: string;
export declare const CONFIG_FILENAMES: string[];
