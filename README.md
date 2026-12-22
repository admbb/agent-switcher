# Agent Switcher

桌面端多平台 AI 账号与额度管理工具（Tauri 2 + React + TypeScript），附带自托管局域网同步与远程控制服务端（Docker / Node.js）。

当前版本：桌面端 `v0.2.37` · Docker 同步服务 `v2.3.10`

## 主要功能

- **多平台统一总览**：支持 Codex、Antigravity、WorkBuddy（国内版/国际版及 CodeBuddy CLI）、GitHub Copilot、Cursor。
- **本机会话 Token 用量与汇总**：只读扫描 `~/.gemini/antigravity` 与 `~/.codex/sessions`，在客户端总览与 Docker 网页控制台中提供多 Agent 合并汇总、占比条、堆叠汇总 / 分项对比切换及五项拆分（输入、输出、缓存读取、缓存写入、推理）。
- **Codex / Antigravity 自动换号**：
  - 阈值触发、周额度 ≤ 2% 及重置前 15 分钟暂缓保护、授权过期（401）/ 受限自动切号。
  - Codex 实时会话日志监听（`usage_limit_exceeded` / `You've hit your usage limit.`），硬触发绕过全局冷却并保留单目标冷却。
  - 支持四种选号优先级策略：**剩余额度最高优先**、**最先重置优先**、**最久未使用优先**、**自定义账号顺序优先**（置顶 / 上移 / 下移）。
  - 冷却时间戳与最近 20 条自动切号记录持久化到本地 `auto-switch-state.json`。
- **局域网同步与远程控制**：加密账号库同步、多客户端 Codex 额度刷新协调、设备状态上报、网页端远程切号/刷新及 Home Assistant REST API。

## 目录结构

```text
.
├── src/                  # React 前端界面、总览、设置、托盘菜单与工具库
├── src-tauri/            # Tauri 2 / Rust 后端、调度器、本地会话统计及子 crate
│   ├── crates/am-core/
│   └── crates/wb-switch-core/
├── sync-server/          # Docker 局域网同步服务与嵌入式网页控制台 (public/index.html)
├── tests/                # 前端与工具函数单元测试 (node --test)
├── scripts/              # 版本更新与发布脚本
├── release-notes/        # 各版本发布说明
└── .github/workflows/    # 多平台打包、回归测试与 Docker 镜像发布工作流
```

## 开发与验证

### 前端

```bash
pnpm install
pnpm dev       # 本地前端开发
pnpm test      # 前端单元测试
pnpm build     # TypeScript 检查与 Vite 构建
```

### 桌面端（Tauri）

```bash
pnpm tauri:win build --no-bundle   # Windows 本地构建（不打包安装包/签名）
pnpm tauri build                   # macOS / Linux 构建
```

### Docker 同步服务

```bash
node --test sync-server/server.test.mjs
```

部署与升级说明详见 [sync-server/README.md](./sync-server/README.md)。

## 许可证

详见 [LICENSE](./LICENSE)。
