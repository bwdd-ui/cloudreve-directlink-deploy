# Cloudreve 直链云盘 · WorkBuddy 云电脑部署实战教程

> 在 WorkBuddy 云电脑（沙箱）里部署 **Dark-CC 社区版 Cloudreve v4.23.10**，一键变成随时可访问的**在线直链云盘**。
> 本教程记录了从零搭建到公网可访问的**完整过程 + 14 个真实踩坑记录**，跟着做可以少走几小时弯路。
>
> - 原始教程（对接移动云盘版）：[cloudreve对接移动云盘—获取下载直链教程](https://blog.xiaoxinbk.cn/archives/63.html)
> - 本项目适用场景：**没有云服务器**，手头只有 WorkBuddy 云电脑/沙箱，也想拥有不限空间的直链网盘

## 效果

- 手机/电脑浏览器打开一个分享链接，就是完整的网盘界面（多用户、分享链接、WebDAV 都支持）
- 文件存在云电脑磁盘里（实测 119G 可用），界面里一键复制**外发下载直链**
- 直链发给任何人，对方浏览器直接下载，速度走云电脑带宽，不需要登录

## 两种方案怎么选

| 对比项 | 原教程（雨云服务器 + 移动云盘） | 本教程（WorkBuddy 云电脑） |
|---|---|---|
| 需要买服务器 | 需要（2核2G 起） | 不需要，云电脑就是服务器 |
| 文件存放 | 移动云盘（40G~14T，上传下载不限速） | 云电脑本地磁盘（本教程实测 119G 空闲） |
| 直链下载 | 浏览器直连移动云盘，服务器不耗流量 | 浏览器直连云电脑，同机直读 |
| 难点 | 抓 Authorization / x-yun-tid | 发布网关的鉴权头改写（本文核心踩坑） |
| 适合人群 | 想要海量空间、已有移动云盘账号 | 没服务器、想十分钟跑通先玩起来 |

> 两套方案可以共存：先按本教程把 Cloudreve 跑起来，以后想接移动云盘，直接在后台「存储策略」里按原教程添加即可，数据不受影响。

## 架构

```mermaid
flowchart LR
    A[手机/电脑浏览器] -->|https + sharecode| B[WorkBuddy 发布网关]
    B --> C[authproxy<br/>双端口 5200/5201]
    C -->|还原 Authorization| D[Cloudreve v4.23.10<br/>127.0.0.5:52100 对外隐身]
    D --> E[(云电脑本地磁盘<br/>data/uploads)]
```

关键设计：**Cloudreve 对外隐身**（绑定 `127.0.0.5:52100`，网关扫不到），**authproxy 是唯一入口**，负责注入 JS 补丁 + 还原令牌头。

---

## 一、安装 Cloudreve（5 分钟）

WorkBuddy 云电脑是 x86_64 Ubuntu，直接下载 Dark-CC 分支（**不是官方版**，移动云盘策略是它家 v4.23.7 起才有的；本项目用 v4.23.10）：

```bash
mkdir -p /workspace/cloudreve && cd /workspace/cloudreve
curl -sL -o cloudreve.tar.gz "https://github.com/Dark-CC/cloudreve/releases/download/v4.23.10/cloudreve_v4.23.10_linux_amd64.tar.gz"
tar -zxvf cloudreve.tar.gz && chmod +x ./cloudreve
```

首次启动（生成 `data/` 配置和 SQLite 数据库，默认监听 5212）：

```bash
./cloudreve
# 看到 "Listening to :5212" 即成功，Ctrl+C 停掉，后面用脚本托管
```

## 二、注册管理员

Cloudreve v4 **不在终端打印密码**，第一个注册的账号自动成为管理员：

```bash
curl -s -X POST http://127.0.0.1:5212/api/v4/user \
  -H "Content-Type: application/json" \
  -d '{"email":"admin@test.local","password":"你的密码","username":"admin"}'
```

返回 `"status":"active"` 即成功。浏览器打开 `http://127.0.0.1:5212` 登录，后台在 `/admin`。

## 三、确认本地存储

默认自带「Default storage policy（local）」，Admin / User 组默认已绑定本地策略。想调大普通用户配额（默认 1G）：

```bash
sqlite3 data/cloudreve.db "update groups set max_storage=1099511627776 where id=2"
```

（沙箱一般没有 sqlite3，用 python3 的 sqlite3 模块也行；改库前先停进程。）

## 四、发布为云应用 + 桥接（核心）

在 WorkBuddy 对话里加载「发布为应用」技能，发布 `/workspace/cloudreve`。**但直接发布会踩进一堆坑**（见下文踩坑记录），正确姿势是先把桥接层 `authproxy.js` 放进项目目录，再用下面的启动脚本 + 发布参数：

`start.sh`（见本仓库）启动后，Cloudreve 绑 `127.0.0.5:52100`，authproxy 监听 5200/5201。

发布命令（技能脚本）：

```bash
node <skill目录>/scripts/publish.js --dir /workspace/cloudreve \
  --port 5200 --language go --install-cmd "" \
  --start-cmd "bash /workspace/cloudreve/runall.sh"
```

其中 `runall.sh` 必须是**前台阻塞**的（见坑 9）：

```bash
#!/bin/bash
cd /workspace/cloudreve
exec env PORT=5200,5201 node authproxy.js
```

发布成功后会得到形如 `https://xxxx.app.workbuddy.host/?sharecode=XXXX` 的分享链接，打开就是网盘。

## 五、修复直链地址

界面里复制的直链如果是 `http://localhost:5212/f/...`，说明站点地址没改。Cloudreve 把它存在**数据库** `settings` 表里（conf.ini 里的 SiteURL 不起作用）：

```bash
pkill -x cloudreve   # 改库前停进程
python3 -c "
import sqlite3
con=sqlite3.connect('/workspace/cloudreve/data/cloudreve.db')
con.execute(\"update settings set value='https://你的发布域名.app.workbuddy.host' where name='siteURL'\")
con.commit()"
# 重新启动
bash start.sh
```

## 六、直链使用规则

发布网关要求所有 URL 都必须带分享凭据 `sharecode`，所以**把直链发给别人时，末尾必须拼接**：

```
https://你的域名/f/xxxx/文件名?sharecode=你的sharecode
```

- 已登录网盘的浏览器：点文件直接下载即可，不用拼
- 外发直链：不拼 sharecode 会被网关拦下（403）
- 已实测：全新浏览器 + 拼 sharecode 的直链，8.6MB APK 完整下载无压力

## 七、邮箱体系：SMTP 发信 + 注册邮箱验证 + 配额

### 1. 配置 QQ 邮箱 SMTP（其他邮箱同理）

QQ 邮箱要在网页版「设置 → 账户 → POP3/SMTP 服务」里开启服务并**生成授权码**（不是 QQ 密码）。Cloudreve 的 SMTP 配置存在 `settings` 表里，需要的键一个都不能少：

| 键名 | 值（QQ 邮箱示例） |
|---|---|
| `smtpHost` | `smtp.qq.com` |
| `smtpPort` | `587` |
| `smtpEncryption` | `tls` |
| `smtpUser` | `你的QQ邮箱` |
| `smtpPass` | `授权码` |
| `smtpAuth` | `true` |
| `smtpAuthType` | `LOGIN` |
| `fromAdress` | `你的QQ邮箱` ← **注意官方就拼错了（Adress），键名必须照抄** |
| `fromName` | 发件人显示名（随意，如 `Cloudreve`） |

一键写入脚本（先停进程再改库）：

```bash
pkill -x cloudreve
python3 - <<'EOF'
import sqlite3, datetime
con = sqlite3.connect('/workspace/cloudreve/data/cloudreve.db')
ts = datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S.000000000 +0800 CST')
conf = {
    'smtpHost': 'smtp.qq.com', 'smtpPort': '465', 'smtpEncryption': 'ssl',
    'smtpUser': '你的QQ邮箱', 'smtpPass': '你的授权码', 'smtpAuth': 'true',
    'smtpAuthType': 'LOGIN', 'fromAdress': '你的QQ邮箱', 'fromName': 'Cloudreve',
}
for k, v in conf.items():
    con.execute('update settings set value=? where name=?', (v, k))
    # 键不存在时插入（settings 表 created_at 非空，必须带时间戳）
    con.execute(
        'insert into settings (created_at,updated_at,deleted_at,name,value) '
        'select ?,?,NULL,?,? where not exists (select 1 from settings where name=?)',
        (ts, ts, k, v, k))
con.commit()
EOF
bash start.sh
```

验证：开启邮箱验证后注册一个新用户，激活邮件能收到即打通。

### 2. 开启「注册必须邮箱验证」

```bash
python3 -c "
import sqlite3
con=sqlite3.connect('/workspace/cloudreve/data/cloudreve.db')
con.execute(\"update settings set value='1' where name='email_active'\")
con.commit()"
```

`email_active=1` 后，注册接口不再直接建号，而是先发激活邮件（v4 是激活链接制）。**测试发信是否成功的小技巧**：用「邮箱+后缀」注册（如 `123456+test@qq.com`，QQ 邮箱会投递到同一收件箱），能看到激活邮件就说明 SMTP 全链路 OK，测完把未激活的测试号删掉即可。

### 3. 用户组配额

普通用户默认 1G（`groups` 表 `max_storage`，单位字节）。按需调整（改完重启）：

```bash
python3 -c "
import sqlite3
con=sqlite3.connect('/workspace/cloudreve/data/cloudreve.db')
con.execute('update groups set max_storage=1073741824 where id=2')  # id=2 是 User 组，1GB
con.commit()"
```

### 4. 修改管理员账号邮箱 / 密码

- 改邮箱：直接改库最稳（`update users set email='新邮箱' where id=1`）
- 改密码：**管理 API 是个坑**——`PUT /api/v4/admin/user/1` 传 `password` 或 `new_password` 都返回 200 但**实际不生效**。Cloudreve v4 的密码存储格式是 `盐:sha256(密码+盐)`（32 位十六进制盐），直接算好写库最快：

```bash
pkill -x cloudreve
python3 - <<'EOF'
import sqlite3, hashlib, secrets
con = sqlite3.connect('/workspace/cloudreve/data/cloudreve.db')
salt = secrets.token_hex(16)
newhash = hashlib.sha256('你的新密码'.encode() + salt.encode()).hexdigest()
con.execute('update users set password=? where id=1', (salt + ':' + newhash,))
con.commit()
EOF
bash start.sh
```

---

## 踩坑大全（精华，按踩到的时间顺序）

### 坑 1：发布脚本 `$PORT` 注入失效，服务监听空端口

- **现象**：`Listening to "0.0.0.0:"`，就绪探测失败
- **根因**：发布脚本对 node 语言用 `PORT=<port>` 环境前缀，但这个前缀**只作用于 `&&` 链的第一段命令**；对其他语言则把 `$PORT` 字面替换成端口。自定义启动命令里写 `$PORT` 时被误判成 node，展开成了空串
- **解法**：强制 `--language go`，让脚本走「字面替换」路径；或者干脆不用 `$PORT`，把端口写死

### 坑 2：登录后立刻被弹回登录页（永远 401）

- **现象**：输入邮箱密码，提交后跳到 `/session?redirect=/home`，又回到登录页；页面报「请先登录」
- **根因**：发布网关会把浏览器请求里的 **`Authorization` 头改写成网关自己的令牌**（`Bearer sit_xxx`）。Cloudreve 全靠这个头鉴权，于是所有 API 都返回 `code:401`
- **验证方法**：发布一个「回显请求头」的小服务，用带 `Authorization` 的请求打它，看收到的是什么
- **解法**：见坑 3 + 坑 4 组合拳（authproxy）

### 坑 3：`x-cr-auth` 是网关保留头，不能用

- **现象**：把真实令牌放进自定义头 `x-cr-auth` 想走私出去，结果上游还是 401
- **根因**：抓包发现 `x-cr-auth` 是**网关自己管理的头**，它的值会被网关覆盖成（改写后的）Authorization 值。更糟的是：**只要请求带了 Authorization 头（哪怕值是假的），其他自定义头的值也可能被污染**
- **解法**：换一个网关不认识的名字 `Cloudreve-Auth`；并且前端**彻底删掉 Authorization 头**，只发 `Cloudreve-Auth`（删掉是关键：只要 Authorization 存在，网关就会污染其他头）

### 坑 4：网关把首页 HTML 缓存成「冻结快照」

- **现象**：往 HTML 里注入的脚本死活不生效；所有路径返回同一个 md5 的旧 HTML；换了应用名、新域名也没用
- **根因**：发布网关按 runtime 缓存首页快照（HTML 只取一次），API 请求倒是实时透传。响应里带 `Cache-Control: no-store` 的候选还会被它跳过
- **解法**：不指望 HTML，**把补丁注入到 JS 资产里**（`/assets/*.js` 是实时透传的）；首次发布就用干净的发布配置，一次到位

### 坑 5：注入 JS 后页面变成乱码

- **现象**：页面 title 为空，body 全是二进制乱码
- **根因**：网关转发浏览器的 `Accept-Encoding: gzip`，上游返回 gzip 压缩体；代理直接按原始字节拼接注入，等于往压缩包里塞明文
- **解法**：代理向上游发请求时强制 `Accept-Encoding: identity`（禁压缩）

### 坑 6：网关会扫端口，绕过声明的应用端口

- **现象**：发布时声明 5200，公网流量却打到 5212/5200 上另一个进程；杀掉那个进程公网直接 502
- **根因**：网关有自己的端口扫描/选择逻辑，声明的端口不总被尊重
- **解法**：反向利用——把 Cloudreve 绑到 `127.0.0.5:52100`（整个 127/8 都是回环，网关扫不到），对外只留 authproxy 的 5200/5201，**两个端口跑同一个代理**，网关选哪个都命中

### 坑 7：直链是 `localhost:5212`

- **现象**：界面复制的直链在手机上打不开
- **根因**：Cloudreve 把站点地址存在**数据库** `settings` 表（`siteURL`），conf.ini 写 `SiteURL` 不生效；首次启动默认值就是 `http://localhost:5212`
- **解法**：改库（见上文第五节），重启进程

### 坑 8：直链外发 403

- **现象**：自己浏览器里直链能下，发给别人就 403
- **根因**：发布网关要求每个 URL 都带 `sharecode` 凭据；302 跳转后的签名下载地址不带它
- **解法**：外发直链手动拼 `?sharecode=你的sharecode`；实测全新浏览器 + 拼 sharecode 一跳到底能正常下载

### 坑 9：发布系统的自启动会清理后台进程

- **现象**：启动脚本里 `nohup node proxy &` 的代理活不过发布重启；`setsid` 都救不了
- **根因**：发布基础设施按会话清理进程树；且启动脚本自己退出（`echo READY; exit`）后整个 PTY 会话被回收
- **解法**：**单进程前台阻塞**：一个 node 进程监听多个端口（`PORT=5200,5201`，代码里循环 `listen`），`exec` 顶替脚本进程，永不退出

### 坑 10：`pkill` 自杀

- **现象**：执行 `pkill -f xxx` 整个终端命令直接 SIGTERM
- **根因**：bash 工具的命令行里含有匹配串本身（比如后续 `--start-cmd` 参数里也写了 `xxx`），pkill 把自己的 shell 杀了
- **解法**：用 `pkill -x 精确进程名` / `fuser -k 端口/tcp`，或把杀进程和含关键字的命令拆成两步执行

### 坑 11：管理 API 改密码「假成功」

- **现象**：`PUT /api/v4/admin/user/1` 传 `password` / `new_password` 都返回 `code:0`，但新密码登录不上、旧密码依然有效
- **根因**：该接口对密码字段不生效（可能需要完整的用户对象+特定字段组合，文档缺失），纯踩
- **解法**：直接改库。先看 `users.password` 的格式（`盐:哈希`，实测 `sha256(密码+盐)`），用 `secrets.token_hex(16)` 生成新盐算哈希写回（见上文「修改管理员账号密码」）
- **附**：调试 API 假成功的通用套路——先 GET 完整对象再按原样 PUT 回去，只改动需要的字段；不行就找哈希算法直接改库

### 坑 12：SMTP 发信报 `failed to parse mail address "\"Cloudreve\" <>"`

- **现象**：配置完 smtpHost/Port/User/Pass，注册时报「Failed to send activation email」，Debug 模式下看到发件人地址是 `"Cloudreve" <>`——**地址是空的**
- **根因**：发件人地址的设置键叫 **`fromAdress`**（官方把 Address 拼成了 Adress，少一个 s），默认为空；而且 `smtpAuth`、`smtpAuthType`、`fromAdress` 三个键默认根本不在表里，必须自己插入（插入时 `created_at` 非空约束别忘了）
- **排查顺序**：① 开 `conf.ini` 的 `Debug = true` 看真实报错（普通模式只有一句 Failed to send）；② 用 `python3 smtplib.SMTP_SSL` 直连 SMTP 验证端口/授权码本身没问题；③ 再回头查应用配置键
- **解法**：补全 9 个键（见第七节表格），重启进程

### 坑 13.5：配置全对，发信报 `Exception while sending email: EOF`

- **现象**：SMTP 键全补齐、fromAdress 已填，但发信日志反复报 `EOF, queue will be reset in 10 seconds`；同一授权码用 Python `smtplib.SMTP_SSL` 直连 465 却能发
- **根因**：这版 Cloudreve 的 `ssl`（隐式 TLS，465 端口）实现有兼容问题，握手阶段被 QQ 服务器断开
- **解法**：改用 **STARTTLS**——`smtpPort=587` + `smtpEncryption=tls`，实测日志出现 `Email sent to "xxx", title: "[Cloudreve] 激活你的账号"`
- **注意**：激活邮件里的激活链接经发布网关访问时要带 sharecode，否则打开就是「链接不完整」页
- **一劳永逸**：直接改邮件模板，让链接自带 sharecode（激活链接格式为 `/user/activate_email/{id}?sign=xxx`，自带 query 所以用 `&` 追加）：

```bash
python3 -c "
import sqlite3
con=sqlite3.connect('/workspace/cloudreve/data/cloudreve.db')
for t in ('mail_activation_template','mail_reset_template'):
    con.execute(\"update settings set value=replace(value,'{{ .Url }}','{{ .Url }}&sharecode=你的sharecode') where name=?\",(t,))
con.commit()"
# 重启后重发激活邮件即可
```

### 坑 13：改库后配置「不生效」

- **现象**：明明 update 成功了，行为还是老样子
- **根因**：Cloudreve 启动时把 settings 读进内存，改库不重启等于没改；`conf.ini` 里部分配置（如 `SiteURL`）也会被数据库同名设置覆盖
- **解法**：改库后必须重启进程；遇到「conf.ini 改了没用」优先怀疑数据库里同名设置

## 常见问题 FAQ

<details>
<summary>注册/登录报「请先登录」但账号密码正确？</summary>

看坑 2/3/4：几乎必然是发布网关改写了鉴权头，用 authproxy 就能解决。
</details>

<details>
<summary>想接移动云盘（不限速 + 更大空间）怎么办？</summary>

按原教程后台添加「移动云盘」存储策略：F12 抓 `Authorization`（整行 Basic 开头）和 `x-yun-tid`，后台 → 存储策略 → 移动云盘，粘贴保存，再把用户组默认策略切过去。注意把 Admin 组也切过去，否则管理员上传仍走本地。
</details>

<details>
<summary>上传报 403「No storage policy is available for your group」？</summary>

用户组没绑存储策略：后台 → 用户组 → 编辑 → 可用存储策略选一个。匿名组没策略属正常。
</details>

<details>
<summary>以后怎么升级 Cloudreve？</summary>

停进程 → 备份整个 `data/` 目录 → 换新版二进制 → 重启。`data/` 不动，账号、策略、文件记录都在。
</details>

<details>
<summary>安全提醒</summary>

- 网关的 `sharecode` 就是访问凭据，等于链接密码，不要公开到不信任的地方
- GitHub 令牌等敏感信息不要提交进仓库
- 管理员密码请用强密码
</details>

## 文件清单

| 文件 | 用途 |
|---|---|
| `authproxy.js` | 桥接代理（注入补丁 + 还原令牌头，单进程双端口） |
| `start.sh` | 一键启动（拉起 cloudreve + authproxy 并等待就绪） |
| `README.md` | 本教程 |

## 目录约定

```
/workspace/cloudreve/
├── cloudreve          # 主程序（v4.23.10）
├── authproxy.js       # 桥接代理
├── runall.sh          # 发布用前台启动脚本
├── start.sh           # 本地一键启动
└── data/              # SQLite 数据库 + 上传的文件（data/uploads/）
```

## 致谢

- [Dark-CC/cloudreve](https://github.com/Dark-CC/cloudreve)（社区分支，含移动云盘策略）
- 原教程：[小新博客 - cloudreve对接移动云盘](https://blog.xiaoxinbk.cn/archives/63.html)
- [Cloudreve 官方](https://github.com/cloudreve/Cloudreve)

## License

MIT
