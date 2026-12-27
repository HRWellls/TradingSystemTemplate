# TradingSystemTemplate

本地单用户资产看板，覆盖股票、债券、现金、黄金和多策略。页面展示持仓、行情、定投与止盈档位，并提供股票基金的净值回测。

## 离线演示

```bash
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
TRADING_DEMO=1 .venv/bin/python server.py
```

访问 [组合总览](http://127.0.0.1:8000/) 或 [配置编辑页](http://127.0.0.1:8000/configuration.html)。演示使用 `examples/` 中的虚构配置和持仓、固定程序生成的行情。两份多策略成分共用一个指数，分别采用点数与百分比阶梯，债券组包含利率债和信用债。初次检出默认进入此模式。

```bash
TRADING_DEMO=1 .venv/bin/python scripts/daily_telegram_report.py --dry-run --no-refresh
TRADING_DEMO=1 .venv/bin/python -m unittest discover -s tests -p test_offline_demo.py -v
```

## 使用自己的配置

将 `examples/config.json` 和 `examples/portfolio-snapshot.json` 复制到自己的运行目录，按需要替换示例标的和持仓记录，再用该目录启动。

```bash
TRADING_RUN_DIR=~/trading-runtime .venv/bin/python server.py
```

运行目录的两个 JSON 文件分别保存组合配置和持仓快照。行情缓存写入同目录下的 `data/`。应用默认绑定本机回环地址。个人运行文件应保存在独立目录。

## 配置与策略

- `portfolio.totalTarget` 乘以五类资产各自的 `ratio` 得出预算。`independentLimit` 可为仓位满度另设额度，多策略使用共享额度。金额以元计，预算换汇与快照的估值汇率分别维护。
- `instruments` 设行情身份。组合成分有自己的稳定 `id`，通过 `instrumentId` 引用目录。基金代码用六位字符串。债券类别权重由类别内的基金权重相加。
- `strategies` 保存类型和参数。组合成分通过 `strategyId` 选择实例。股票页支持历史回撤定投和门槛回撤定投，多策略页还支持事件补仓和指数点位阶梯。遗留策略仍可用。
- 将成分设为 `enabled: false` 后停止发出策略信号，仍保留持仓。按权重分配的成分需同时将目标权重调为零。退出前先结清或迁移持仓。快照缺少记录表示未知，显式零额表示已确认零仓位。
- 指数止盈分别给出本档比例和累计比例。持仓未知会显示待核对。事件补仓和分档止盈应结合人工成交记录核对。
- 股票回测按所选窗口更新峰值，以前一净值日或对齐的指数信号确定当日金额，按单位净值计算成交和分红再投资。

配置编辑页默认打开「新增或编辑基金」。选资产组和标的，在同一个表单填写标的信息、组内权重和买卖规则。可以直接沿用现有标的或策略，调整策略参数时会为当前成分生成独立规则。组内其他标的的权重可在原地修改，也可以用「按当前比例分配剩余权重」填入，再核对预览。

保存前预览权重、模拟档位和持仓影响。在同一个配置编辑页的「编辑方式」选择「新增或编辑现金期限」，可调整期限、权重、默认年化和到期处理。实际存单在现金详情页记录。编辑总预算或温度计时，可切换到「高级 JSON 配置」。保存后重启服务。上一次文件保存在同目录下的 `config.previous.json`，恢复后同样需要重启。

## 日报演示

离线示例使用 `--dry-run` 打印日报。公开仓库的 CI 运行离线测试，并生成同一份虚构日报。
