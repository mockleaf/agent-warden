import os from 'node:os';
import path from 'node:path';

/** 扫描与钩子管理共用客户端目录；显式注入的测试目录不读取真实用户环境。 */
export class AgentPaths {
  public static codexHome(homeDir = os.homedir(), useEnvironment = homeDir === os.homedir()): string {
    return (useEnvironment && process.env.CODEX_HOME?.trim()) || path.join(homeDir, '.codex');
  }
}
