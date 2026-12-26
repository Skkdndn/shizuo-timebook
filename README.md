# 时作 · 多人时间统计与排行榜

一个可部署到 Cloudflare Workers 的多用户时间记录网页。每位用户拥有独立账号和计时记录；浏览器只负责交互，有效时长与排行榜由服务端重新计算。

公开访问地址：<https://shizuo-timebook.shizuo-timebook.workers.dev>

## 功能

- 手动补录、删除记录，并可点进任一时段修改开始和结束时间；自动阻止同类型重叠记录
- 今日、本周有效时长，以及本月、统计以来的日均有效时长
- 首页日期与深圳实时天气（Open-Meteo）
- 北京时间自然周、自然月、累计排行榜
- 每日热力日历（打开时当前周居中）、每月日均有效时长
- 按选中日期查看当天原始计时，并输入小时或分钟数增加、减少当天有效时长
- 响应式手机与电脑布局
- 密码使用 PBKDF2-SHA256 加盐哈希，登录 Cookie 为 HttpOnly、SameSite=Lax，服务端仅保存会话令牌摘要

## 重要边界

普通网页不能读取手机或电脑操作系统的全局亮屏、锁屏与游戏时长。公开网页当前展示时间统计、补录和时段编辑，不再展示在线计时与个人规则面板；计时 API 仍保留给已有客户端兼容使用。Mac 本机自动亮屏检测保留在用户的桌面版中。

公开版不是桌面版数据的云端同步。个人计时数据、论文库、备份文件均未进入此仓库。

## 本地运行

需要 Node.js 20+：

```bash
npm install
npm run db:local
npm run dev
```

打开 `http://127.0.0.1:8787`。本地数据库位于 `.wrangler/`，不会上传到 Git。

运行计分单元测试：

```bash
npm test
```

## 部署到 Cloudflare

1. 登录 Cloudflare：

   ```bash
   npx wrangler login
   ```

2. 创建 D1 数据库：

   ```bash
   npx wrangler d1 create timebook-db
   ```

3. 把命令返回的 `database_id` 写入 `wrangler.toml` 的 `database_id` 字段。仓库中的 ID 指向本项目现有的线上数据库；自己重新部署时请换成第 2 步返回的新 ID。

4. 初始化线上表结构：

   ```bash
   npm run db:remote
   ```

5. 部署：

   ```bash
   npm run deploy
   ```

部署完成后 Wrangler 会输出 `https://<Worker 名称>.<子域>.workers.dev` 链接。可在 Cloudflare Dashboard 给 Worker 绑定自定义域名，或开放注册让朋友自行创建账号。

## 计分规则

默认规则：`max(0, 屏幕时间 − 游戏时间)`。

每位用户可以把屏幕计入比例和游戏扣除比例分别设置为 `0%—200%`，并设置：

- 单段最短计入时长（0—240 分钟，0 表示不限）
- 每日计分上限（0—1440 分钟，0 表示不限）

服务端按北京时间自然日拆分跨夜记录，先在每天应用规则，再汇总至周、月和累计。规则修改会重算该用户全部历史记录及排行榜。

每日时长可以在“每日时长”模块中手动增减。手动调整会按天保存，并同步到首页统计、热力图、日均时长与排行榜；减少到 0 分钟为止，增加后不能超过个人每日上限（未设置上限时最多 1440 分钟）。原始计时记录保持不变，可单独清除手动调整。

在“每日时长”的当天列表点击任一时段或“修改”，可以调整开始、结束时间。结束时间必须晚于开始时间、不能位于未来、单段不能超过 7 天，也不能与另一条同类型记录重叠。

## API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `POST` | `/api/auth/register` | 创建账号并设置登录 Cookie |
| `POST` | `/api/auth/login` | 登录 |
| `POST` | `/api/auth/logout` | 退出并作废当前会话 |
| `GET` | `/api/me` | 当前用户、规则与全部记录 |
| `PUT` | `/api/rules` | 保存个人计分规则 |
| `POST` | `/api/timer/start` | 开始屏幕或游戏计时 |
| `POST` | `/api/timer/heartbeat` | 计时心跳 |
| `POST` | `/api/timer/stop` | 停止计时 |
| `POST` | `/api/sessions` | 补录一段记录 |
| `PATCH` | `/api/sessions/:id` | 修改一段记录的开始、结束时间 |
| `DELETE` | `/api/sessions/:id` | 删除已完成记录 |
| `POST` | `/api/adjustments` | 为选中日期增加或减少有效分钟数 |
| `DELETE` | `/api/adjustments/:day` | 清除某天的手动调整 |
| `GET` | `/api/leaderboard?period=week\|month\|all` | 服务端计算排行榜 |
| `GET` | `/api/weather` | 获取深圳实时天气并缓存 10 分钟 |

## 目录

```text
public/       静态前端
src/worker.js Cloudflare Worker API 与账号逻辑
src/logic.js 服务端计分规则
migrations/   D1 数据库表结构与每日时长调整表
test/         计分单元测试
```

## 隐私

- 仅公开用户的排行榜昵称、有效分钟数、名次与规则摘要。
- 用户名、原始计时记录、备注和密码摘要不会出现在排行榜响应中。
- 可将注册链接只发给信任的人，并在生产环境按需要增加邀请码、邮箱验证或管理员封禁。
