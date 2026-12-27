# 望长盈交易系统

本地单用户资产看板，覆盖股票、债券、现金、黄金和多策略。页面展示持仓、行情、定投与止盈档位，并提供股票基金的净值回测。

## 离线演示

```bash
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
TRADING_DEMO=1 .venv/bin/python server.py
```

访问 [组合总览](http://127.0.0.1:8000/) 或 [配置编辑页](http://127.0.0.1:8000/configuration.html)。演示使用 `examples/` 中的虚构配置和持仓、固定程序生成的行情。两份多策略成分共用一个指数，分别采用点数与百分比阶梯，债券组包含利率债和信用债。无根目录配置的检出默认进入此模式。

```bash
TRADING_DEMO=1 .venv/bin/python scripts/daily_telegram_report.py --dry-run --no-refresh
TRADING_DEMO=1 .venv/bin/python -m unittest discover -s tests -p test_offline_demo.py -v
```

## 个人运行目录

旧目录中的配置和快照可以迁移到一个新目录。命令保留原始文件，并沿用现有持仓 ID、债券基金代码键和现金期限键。

```bash
.venv/bin/python scripts/migrate_runtime.py . ~/trading-runtime
TRADING_RUN_DIR=~/trading-runtime .venv/bin/python server.py
TRADING_RUN_DIR=~/trading-runtime .venv/bin/python scripts/daily_telegram_report.py --dry-run
```

`TRADING_RUN_DIR` 内包含 `config.json`、`portfolio-snapshot.json` 和运行时 `data/` 缓存。服务、回测、缓存预热及日报使用同一入口。`TRADING_CONFIG` 和 `TRADING_SNAPSHOT` 可分别覆盖文件路径。仍从旧目录启动的进程会继续读取根目录文件。

服务默认绑定本机回环地址。配置、快照和汇总分别通过 `/api/config`、`/api/portfolio/snapshot`、`/api/portfolio/summary` 提供，静态服务只映射页面与资源文件。金额隐藏是页面显示选项。

## 重启服务

如果这台 Mac 已通过 LaunchAgent 注册 `com.tradingsystem.server`，在登录用户的终端运行以下命令。更新代码或保存配置后都可以用这条命令重启。

```bash
launchctl kickstart -k "gui/$(id -u)/com.tradingsystem.server"
```

查看服务状态，并确认新版配置接口返回 `200`。

```bash
launchctl print "gui/$(id -u)/com.tradingsystem.server"
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8000/api/config
```

对于在终端手动启动的服务，先按 `Ctrl+C` 停止，再重新执行启动时使用的命令，并带上相同的运行目录或演示环境变量。

## 配置与策略

- `portfolio.totalTarget` 乘以五类资产各自的 `ratio` 得出预算。`independentLimit` 可为仓位满度另设额度，多策略使用共享额度。金额以元计，预算换汇与快照的估值汇率分别维护。
- `instruments` 设行情身份。组合成分有自己的稳定 `id`，通过 `instrumentId` 引用目录。基金代码用六位字符串。债券类别权重由类别内的基金权重相加。
- `strategies` 保存类型和参数。组合成分通过 `strategyId` 选择实例。股票页支持历史回撤定投和门槛回撤定投，多策略页还支持事件补仓和指数点位阶梯。遗留策略仍可用。
- 将成分设为 `enabled: false` 后停止发出策略信号，仍保留持仓。按权重分配的成分需同时将目标权重调为零。退出前先结清或迁移持仓。快照缺少记录表示未知，显式零额表示已确认零仓位。
- 指数止盈分别给出本档比例和累计比例。持仓未知会显示待核对。事件补仓和分档止盈应结合人工成交记录核对。
- 股票回测按所选窗口更新峰值，以前一净值日或对齐的指数信号确定当日金额，按单位净值计算成交和分红再投资。

配置编辑页默认打开「新增或编辑基金」。选资产组和标的，在同一个表单填写标的信息、组内权重和买卖规则。可以直接沿用现有标的或策略，调整策略参数时会为当前成分生成独立规则。组内其他标的的权重可在原地修改，也可以用「按当前比例分配剩余权重」填入，再核对预览。

保存前预览权重、模拟档位和持仓影响。在同一个配置编辑页的「编辑方式」选择「新增或编辑现金期限」，可调整期限、权重、默认年化和到期处理。实际存单在现金详情页记录。编辑总预算或温度计时，可切换到「高级 JSON 配置」。保存后重启服务。上一次文件保存在同目录下的 `config.previous.json`，恢复后同样需要重启。

## 私有日报

本机运行的日报每次启动都会读取当前运行目录。网页和日报使用同一配置与快照时，下一次日报会使用刚保存的标的和策略。存款到期行读取逐笔存单记录。

旧版 GitHub Actions 检出仓库后，直接读取随 Git 提交的配置和快照。新版从私有仓库的 Secrets 加载运行数据，Git 推送只更新程序。本机保存配置或录入存单后，更新对应的 Secret 才会影响远端日报。

1. 在私有仓库打开 **Settings → Secrets and variables → Actions**，选择 **New repository secret**。
2. 新增 `TRADING_CONFIG_JSON`，值为当前运行目录中 `config.json` 的完整内容。
3. 新增 `TRADING_SNAPSHOT_JSON`，值为同一目录中 `portfolio-snapshot.json` 的完整内容。
4. 保留已有的 `TELEGRAM_BOT_TOKEN` 和 `TELEGRAM_CHAT_ID`。到 **Actions → Private Telegram report → Run workflow**，选 `main` 手动运行一次，确认 Telegram 收到日报。也可等待下一次正常定时推送。

演示 CI 只打印虚构日报。GitHub 的操作说明见 [Actions Secrets 文档](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets#creating-secrets-for-a-repository)。

## 导出公开候选树

在已有私有工作区运行 `python scripts/export_public_demo.py dist/public-demo`。候选目录采用文件允许列表，包含通用程序、离线样本、演示测试和 CI。发布前在候选目录审查内容、确认许可，再使用该目录建立新的公共仓库。
