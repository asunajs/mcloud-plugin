# smid 设备指纹链（`deviceid` 获取与复用）

**为什么需要它**：`receive`（领AI豆）等领取类接口必须带一个 H5 的 `deviceId`，
不带回 `615`、带错回 `614` —— 而这两句的文案都是「活动太火爆啦」，**看起来像限流**。
细节见 `docs/findings.md` F-018。

实际环境已经确认过：塞进一份有效的 `deviceId`（89 字符，`B` 开头）之后，`receive` 当场领到了东西。

> 本文记录协议形态、实现位置与验证判据。Rust 权威源为
> `mcloud/crates/mcloud-upstream/src/smid.rs`；当前实现位于 `src/mcloud/smid.ts`、
> `src/mcloud/smidRules.ts` 与 `src/crypto/{rsa,aes,des,gzip}.ts`。


## 一、这条链在干什么

`deviceid` **不是本地算出来的串** —— 它是中国移动统一认证（cmpassport）的风控服务
**发下来的**：客户端把一份"浏览器 / WebView 特征"加密上报，服务端回一个 `deviceId`，
客户端在前面**拼一个字母 `B`** 当自己的设备 id 用。

```text
uid = randomUUID()
  ├─ ep     = RSA-PKCS1v15(uid)          公钥：mcloud_crypto::SKLAND_PUBLIC_KEY_B64（**1024 位**）
  └─ priId  = md5(uid)[0..16]            下面那份特征的 AES 密钥
特征体（约 30 字段，含当场随机出来的 smid）
  → tn = md5(getTn(特征体))               ← 先算摘要，再写回 tn 字段
  → 按 RULES 逐字段 DES 加密 + 改名（appId→um、ua→pu、…）
  → JSON → gzip（OS 字节写 19）→ base64
  → AES-CBC/PKCS7 固定 IV，密钥 priId → hex      = data
POST https://slw.h5cmpassport.com:9090/deviceprofile/v4
  { appId, organization, ep, data, os:"web", encode:5, compress:2 }
  → code == 1100 → deviceId = "B" + detail.deviceId
```

## 二、四样东西的生命周期**完全不同**（混起来会把该变的钉死）

| | 会不会变 | 本项目的处理 |
|---|---|---|
| **设备特征**（屏幕、dpr、platform、canvas、cpu 数、ua…） | 实际环境上**不变** | **按账号存一份**，之后复用 |
| **smid 字段** | **每次都变**（内嵌 `yyyyMMddHHmmss` + 现生成 uuid） | 每次现算，**不落库** |
| **deviceId**（`B…`） | 服务端发的，会变 | 每次上报重新取；库里那份只是"最近拿到的" |

注意：旧实现**每跑一次就重随机一份特征** ⇒ 同一台机器每次上报都长成另一台机器的样子，
那正是最容易触发风控核验的姿态。**不跟。**

## 三、四个密码学原语（都要自己写；面板**不提供** crypto）

| 原语 | 用在哪 | 插件现状 |
|---|---|---|
| **RSA-1024 PKCS#1 v1.5 加密** | `ep` | 已实现：`src/crypto/rsa.ts`（BigInt modexp、填充、SPKI 解析） |
| **AES-128-CBC + PKCS7**（固定 IV） | 特征体加密 | 已实现：`src/crypto/aes.ts` |
| **DES**（逐字段） | 按 `DES_RULE` 加密字段 | 已实现：`src/crypto/des.ts` |
| **gzip**（OS 字节 19） | 压缩 | 已实现：`src/crypto/gzip.ts`；DEFLATE stored 块即可，不必实现 Huffman |

已有：md5 / sha1 / sha256 / hmac / base64 / hex（`src/crypto/`）。

注意：**沙箱能力已验证**（`GET /api/caps`）：`BigInt=function`、`DataView=function`，
但 `String.fromCharCode.apply` 十万实参**抛 RangeError** ⇒ 拼大字符串**不能**用 `apply`。
（现有 `bytes.ts` 是逐字节 `+=`，没踩这个坑。）

## 四、两组协议数据

| 内容 | Rust 位置 | 当前实现 |
|---|---|---|
| `SmFingerprint` 字段池与 `caiyun_android_web()` | `smid.rs:91-238` | `src/mcloud/smidRules.ts`，约 30 字段及屏幕、dpr、cpu 候选池 |
| `RULES`：逐字段加密与改名 | `smid.rs:415-593` | `src/mcloud/smidRules.ts` 的 `DES_RULE`，25 条 |

两组数据必须逐条对齐。缺少字段或规则时，上游只返回通用拒绝，无法从响应定位缺失项。

## 五、两个小函数（已在 Rust 里读到，直接可抄）

```rust
smid_string(time_digits, uid):
  v       = time_digits + md5_hex(uid) + "00"
  smsk    = md5_hex("smsk_web_" + v)[0..14]
  return v + smsk + "0"

private_id(uid) = md5_hex(uid)[0..16]
```

## 六、怎么验（三层，缺一不可）

1. **原语层**：对着 Node 的 `crypto` 逐用例比 —— DES/AES/RSA 都有标准测试向量；
  RSA 用 `crypto.generateKeyPairSync` 造一对临时钥匙，**用私钥解出来对拍**。
2. **组装层**：给定同一份指纹、同一时间、同一随机源，特征体必须**逐字节可复现**
  （Rust 那边就是按这个可测性设计的 —— `rng` 是入参）。
3. **实际环境层**：拿服务端真回一个 `deviceId`，再用它去跑 `receive` 领到东西。
  注意：前两层全绿**不等于**第三层能过 —— 这一条是 F-015/F-018 反复教的。

## 七、实现与验证顺序

1. RSA + 测试（最高风险：modexp 写错只会表现为"服务端拒绝"）
2. AES-CBC + 测试
3. gzip（stored 块）+ 测试
4. DES + 测试
5. `RULES` 表 + `SmFingerprint` 照抄
6. `smid.ts` 组装 + 上报 + 解析 `B…`
7. 接进 `sessionExchange`：换票之后同时取 deviceId 并写进会话
8. 实际环境验 `receive`


## 八、四个原语的确切形态（Rust 参考实现）

### AES —— `aes.rs::aes_encrypt_compat(key, message)`

```rust
const AES_FIXED_IV: &[u8; 16] = b"0102030405060708";   // 是 ASCII 数字，不是 0x01…
let k  = fit_key16(key);        // key[0..16] 截断 + 用 **\0** 补齐（不是空格）
let ct = aes_cbc_encrypt(&k, AES_FIXED_IV, msg.as_bytes());  // AES-CBC/**PKCS7**
hex::encode(ct)                 // 输出是 **hex**，不是 base64
```

### DES —— `des.rs::des_encrypt_b64(message, key)`

```rust
let k = fit_key8(key);                    // 同样：截断 + \0 补齐
let padded = pad_zero_to_block(msg);      // **零填充**，不是 PKCS7
for chunk in buf.chunks_mut(8) { ... }    // ECB，逐 8 字节块
base64(cipher)                            // 输出是 **base64**（与 AES 不一样）
// 空明文 ⇒ 返回**空串**（无块可加密），不是错误
```

> 注意：**两处"填充/编码不一样"是最容易抄错的**：AES 是 PKCS7 + hex，
> DES 是零填充 + base64。抄混了的表现是"字段解出来是乱码"，而服务端只会说参数错误。

### gzip —— `gzip.rs::gzip_with_os19_base64(data)`

标准 base64（**不是** URL-safe），gzip 头里 OS 字节写 **19**。
实现上**DEFLATE 用 stored 块就够**（合法 gzip、不必实现 Huffman）——
省下来的几百行正是最容易写错的那部分。

### `tn` —— `tn.rs::get_tn_md5(value) = md5_hex(get_tn(value))`

`get_tn` 的规则（逐条对齐旧实现，**别按直觉改**）：

1. 只处理 JSON 对象；**按键名排序**后遍历（**排序是内容的一部分**）；
2. `number` 一律 `* 10000`：整数 `v*10000`、非整数 `Math.floor(v*10000)`；
3. `object`（含数组，不含 `null`）→ **递归**；
4. 其余 `String(v)` 拼接 —— `null` ⇒ `"null"`（**不是空串**）、bool ⇒ `"true"`/`"false"`。

已知边界（旧实现如此，**不要"同时修好"**）：键排序 JS 按 UTF-16 码元、Rust 按 UTF-8 字节
（特征体的键全是 ASCII，当前等价）；极大数 JS 会出 `1e+21` 而 Rust `f64` 不会
（特征体里碰不到）。

### 已读到的小件（直接可抄）

```rust
smid_string(time_digits, uid):
  v = time_digits + md5_hex(uid) + "00"
  return v + md5_hex("smsk_web_" + v)[0..14] + "0"
private_id(uid) = md5_hex(uid)[0..16]
```

`API_HOST = https://slw.h5cmpassport.com:9090`、`API_PATH = /deviceprofile/v4`、
`ORGANIZATION = FXlyfmWg2AzwbrxDKSv5`、`APP_ID = "default"`、`OK_CODE = 1100`、
`DEVICE_ID_PREFIX = "B"`；上报体 `{appId, organization, ep, data, os:"web", encode:5, compress:2}`。


## 九、DES 那张表**别凭记忆抄** —— 有权威来源

DES 的 S 盒是 512 个任意常量，**手抄错一个字节**的表现是"某个字段解出来是乱码"，
而上游只会回一句参数错误。所以表从**权威来源**取，不从记忆取：

```
mcloud/Cargo.lock:450  →  des 0.8.1
~/.cargo/registry/src/index.crates.io-*/des-0.8.1/src/consts.rs
                        →  SHIFTS[16]、SBOXES[[u8;64];8]
~/.cargo/registry/src/index.crates.io-*/des-0.8.1/src/des.rs
                        →  IP / FP / E / P / PC1 / PC2（以宏参数形式内联）
```

注意：**它的 S 盒是"重排过"的**（`consts.rs` 第 3-9 行的注释写明了）：
标准表用输入 6 位里的**第 1 与第 6 位选行**、中间 4 位选列；
这个 crate 把行/列换成了**高 2 位选行、低 4 位选列** ⇒ 可以直接用 6 位值索引。
**照抄时要连这个约定一起抄** —— 混着用（用重排的表配标准的索引）出来的是
"长度对、内容错"的密文，而它只在跟已知向量对拍时才暴露。

### 验收：用 **FIPS 的已知答案**，不用"跟插件自身算的一样"

```
key = 0x133457799BBCDFF1   plain = 0x0123456789ABCDEF
                        ⇒ cipher = 0x85E813540F0AB405
```

注意：Node 里 `createCipheriv('des-ecb', …)` 在较新版本可能因 legacy provider 而不可用 ⇒
**别把测试押在它上面**，直接钉上面这条 KAT（再加 FIPS 81 的 CBC 向量更稳）。
