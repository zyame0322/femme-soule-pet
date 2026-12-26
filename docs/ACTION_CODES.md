# 梵·醺儿 Q 版桌宠 · 永久动作编号速查表（Action Codes）

> **唯一权威源**：[`pet-packs/femme-chibi-webm/pack.json`](../pet-packs/femme-chibi-webm/pack.json) 的 `actionCodes` 字段（同时同步至本地动画展柜 `http://127.0.0.1:8178/`）。  
> **永不串号铁律**：编号按**文件名永久绑定**、按大类字母前缀独立顺延扩容。**以后新增动作只能在对应分类末尾追加下一序号，严禁重排、插入或复用已废弃编号。**

156 套动作的活跃与归档状态、画面含义及推荐场景见[动作语义总表](./ACTION_SEMANTICS_MAP.md)。

## 使用方式（跑测定位）

1. 用 `--dev` 启动，在右键菜单或偏好设置中开启「显示动作调试角标」，窗口右上角即实时悬浮当前动作编号与短名（如 `W03 左起步`），鼠标完全穿透不挡操作。
2. 若某个动作闪得太快没看清，右键点 **「📋 复制最近动作轨迹」**，即可将最近 20 条动作时间线（含时间 + 编号 + 短名 + 精确 WebM 文件名）复制到剪贴板直接排查。
3. 记下编号（如 `D11` / `W03`），可在本表按 `Ctrl+F` 或在本地展柜搜索框直接输入编号秒定位对应母版文件。

## I 组 · 待机 Idle（已用 15 个，下次新增从 `I16` 起排）

| 永久编号 | 右上角短标 | WebM 资产路径 |
| :--- | :--- | :--- |
| `I01` | 清醒眨眼 | `webm/idle_a_fast4f.webm` |
| `I02` | 清醒轻晃 | `webm/idle_a_gentle6f.webm` |
| `I03` | 微醺待1 | `webm/idle_b_anchor_v1.webm` |
| `I04` | 微醺待2 | `webm/idle_b_anchor_v2.webm` |
| `I05` | 微醺待3 | `webm/idle_b_anchor_v3.webm` |
| `I06` | 微醺弹耳 | `webm/idle_b_b1.webm` |
| `I07` | 微醺举拳 | `webm/idle_b_b2.webm` |
| `I08` | 烂醉待3 | `webm/idle_c_anchor_v3.webm` |
| `I09` | 烂醉待1 | `webm/idle_c_anchor_v1.webm` |
| `I10` | 烂醉待2 | `webm/idle_c_anchor_v2.webm` |
| `I11` | 烂醉爬壁 | `webm/idle_c_c01.webm` |
| `I12` | 烂醉蚊香 | `webm/idle_c_c03.webm` |
| `I13` | 烂醉碰碰 | `webm/idle_c_c07.webm` |
| `I14` | 烂醉摇摆 | `webm/drunk_sway_c.webm` |
| `I15` | 烂醉举拳 | `webm/idle_c_b2_fast.webm` |

## W 组 · 走路与转向 Walk（已用 18 个，下次新增从 `W19` 起排）

| 永久编号 | 右上角短标 | WebM 资产路径 |
| :--- | :--- | :--- |
| `W01` | 左走 | `webm/walk_left_a.webm` |
| `W02` | 右走 | `webm/walk_right_a.webm` |
| `W03` | 左起步 | `webm/turn_walk_start_l.webm` |
| `W04` | 左刹停 | `webm/turn_walk_stop_l.webm` |
| `W05` | 右起步 | `webm/turn_walk_start_r.webm` |
| `W06` | 右刹停 | `webm/turn_walk_stop_r.webm` |
| `W07` | 微醺左走 | `webm/walk_left_b.webm` |
| `W08` | 微醺右走 | `webm/walk_right_b.webm` |
| `W09` | 微醺左起 | `webm/turn_walk_start_l_b.webm` |
| `W10` | 微醺左停 | `webm/turn_walk_stop_l_b.webm` |
| `W11` | 微醺右起 | `webm/turn_walk_start_r_b.webm` |
| `W12` | 微醺右停 | `webm/turn_walk_stop_r_b.webm` |
| `W13` | 烂醉左走 | `webm/walk_left_c.webm` |
| `W14` | 烂醉右走 | `webm/walk_right_c.webm` |
| `W15` | 烂醉左起 | `webm/turn_walk_start_l_c.webm` |
| `W16` | 烂醉左停 | `webm/turn_walk_stop_l_c.webm` |
| `W17` | 烂醉右起 | `webm/turn_walk_start_r_c.webm` |
| `W18` | 烂醉右停 | `webm/turn_walk_stop_r_c.webm` |

## S 组 · 睡眠 Sleep（已用 3 个，下次新增从 `S04` 起排）

| 永久编号 | 右上角短标 | WebM 资产路径 |
| :--- | :--- | :--- |
| `S01` | 入睡 | `webm/sleep_start_a.webm` |
| `S02` | 趴睡 | `webm/sleep_loop_a.webm` |
| `S03` | 醒来 | `webm/sleep_end_a.webm` |

## D 组 · 拎起 / 坠落 / 落地 Drag（已用 20 个，下次新增从 `D21` 起排）

| 永久编号 | 右上角短标 | WebM 资产路径 |
| :--- | :--- | :--- |
| `D01` | 拎起1 | `webm/drag_lift_v1.webm` |
| `D02` | 拎起2 | `webm/drag_lift_v2.webm` |
| `D03` | 拎起3 | `webm/drag_lift_v3.webm` |
| `D04` | 拎起C1 | `webm/drag_lift_c_v1.webm` |
| `D05` | 拎起C4 | `webm/drag_lift_c_v4.webm` |
| `D06` | 坠落A | `webm/air_fall_a_v1.webm` |
| `D07` | 坠落B | `webm/air_fall_b_v4.webm` |
| `D08` | 坠落C3 | `webm/air_fall_c_v3.webm` |
| `D09` | 坠落C4 | `webm/air_fall_c_v4.webm` |
| `D10` | 斜抛C2 | `webm/air_fall_c_v2.webm` |
| `D11` | 落地A1 | `webm/throw_land_a_v1.webm` |
| `D12` | 落地A3 | `webm/throw_land_a_v3.webm` |
| `D13` | 落地A4 | `webm/throw_land_a_v4.webm` |
| `D14` | 落地B1 | `webm/throw_land_b_v1.webm` |
| `D15` | 落地B2 | `webm/throw_land_b_v2.webm` |
| `D16` | 落地B3 | `webm/throw_land_b_v3.webm` |
| `D17` | 落地B4 | `webm/throw_land_b_v4.webm` |
| `D18` | 落地C1 | `webm/throw_land_c_v1.webm` |
| `D19` | 落地C2 | `webm/throw_land_c_v2.webm` |
| `D20` | 落地C4 | `webm/throw_land_c_v4.webm` |

## E 组 · 贴边偷窥 EdgePeek（已用 8 个，下次新增从 `E09` 起排）

| 永久编号 | 右上角短标 | WebM 资产路径 |
| :--- | :--- | :--- |
| `E01` | 左偷窥1待 | `webm/edgepeek_left_v1_idle.webm` |
| `E02` | 左偷窥1 | `webm/edgepeek_left_v1.webm` |
| `E03` | 左偷窥4待 | `webm/edgepeek_left_v4_idle.webm` |
| `E04` | 左偷窥4 | `webm/edgepeek_left_v4.webm` |
| `E05` | 右偷窥1待 | `webm/edgepeek_right_v1_idle.webm` |
| `E06` | 右偷窥1 | `webm/edgepeek_right_v1.webm` |
| `E07` | 右偷窥4待 | `webm/edgepeek_right_v4_idle.webm` |
| `E08` | 右偷窥4 | `webm/edgepeek_right_v4.webm` |

## K 组 · 喝酒 / 干杯 / 爆吐 / 回场（已用 16 个，下次新增从 `K17` 起排）

| 永久编号 | 右上角短标 | WebM 资产路径 |
| :--- | :--- | :--- |
| `K01` | 喝A高 | `webm/drink_a.webm` |
| `K02` | 喝A低 | `webm/drink_a_mild.webm` |
| `K03` | 喝B低 | `webm/drink_b_mild.webm` |
| `K04` | 喝B高 | `webm/drink_b_high.webm` |
| `K05` | 喝C低 | `webm/drink_c_mild.webm` |
| `K06` | 喝C高 | `webm/drink_c_high.webm` |
| `K07` | 干杯A | `webm/cheers_a.webm` |
| `K08` | 干杯B | `webm/cheers_b.webm` |
| `K09` | 干杯C1 | `webm/cheers_c_01.webm` |
| `K10` | 干杯C2 | `webm/cheers_c_02.webm` |
| `K11` | 爆吐憋 | `webm/puke_hold_c.webm` |
| `K12` | 爆吐黑 | `webm/puke_black_c.webm` |
| `K13` | 爆吐滑 | `webm/puke_slide_c.webm` |
| `K14` | 吐回场1 | `webm/puke_return_c_v1.webm` |
| `K15` | 吐回场3 | `webm/puke_return_c_v3.webm` |
| `K16` | 吐回场4 | `webm/puke_return_c_v4.webm` |

## H 组 · 摸头 / 戳耳 Headpat（已用 12 个，下次新增从 `H13` 起排）

| 永久编号 | 右上角短标 | WebM 资产路径 |
| :--- | :--- | :--- |
| `H01` | 摸头A1 | `webm/headpat_a_v1.webm` |
| `H02` | 戳耳A | `webm/headpat_a_v2.webm` |
| `H03` | 摸头A3 | `webm/headpat_a_v3.webm` |
| `H04` | 摸头A4 | `webm/headpat_a_v4.webm` |
| `H05` | 摸头B1 | `webm/headpat_b_v1.webm` |
| `H06` | 戳耳B | `webm/headpat_b_v2.webm` |
| `H07` | 摸头B3 | `webm/headpat_b_v3.webm` |
| `H08` | 摸头B4 | `webm/headpat_b_v4.webm` |
| `H09` | 摸头C1 | `webm/headpat_c_v1.webm` |
| `H10` | 戳耳C | `webm/headpat_c_v2.webm` |
| `H11` | 摸头C3 | `webm/headpat_c_v3.webm` |
| `H12` | 半推半就摸头 | `webm/headpat_c_v4.webm` |

## F 组 · 敏感破防 / 告白 Fluster（已用 12 个，下次新增从 `F13` 起排）

| 永久编号 | 右上角短标 | WebM 资产路径 |
| :--- | :--- | :--- |
| `F01` | 碰角A | `webm/fluster_a_horns.webm` |
| `F02` | 戳脸A | `webm/fluster_a_face.webm` |
| `F03` | 碰尾A | `webm/fluster_a_tail.webm` |
| `F04` | 告白A | `webm/fluster_a_confess.webm` |
| `F05` | 碰角B | `webm/fluster_b_horns.webm` |
| `F06` | 戳脸B | `webm/fluster_b_face.webm` |
| `F07` | 碰尾B | `webm/fluster_b_tail.webm` |
| `F08` | 告白B | `webm/fluster_b_confess.webm` |
| `F09` | 碰角C | `webm/fluster_c_horns.webm` |
| `F10` | 戳脸C | `webm/fluster_c_face.webm` |
| `F11` | 碰尾C | `webm/fluster_c_tail.webm` |
| `F12` | 告白C | `webm/fluster_c_confess.webm` |

## P 组 · 连戳抗议 / 挑衅 / 戳弹 Poke & Taunt（已用 21 个，下次新增从 `P22` 起排）

| 永久编号 | 右上角短标 | WebM 资产路径 |
| :--- | :--- | :--- |
| `P01` | 戳弹 | `webm/poke_b1_bounce.webm` |
| `P02` | 抗议A1 | `webm/poke_warn_a_v1.webm` |
| `P03` | 抗议A3 | `webm/poke_warn_a_v3.webm` |
| `P04` | 抗议A4 | `webm/poke_warn_a_v4.webm` |
| `P05` | 抗议B1 | `webm/poke_warn_b_v1.webm` |
| `P06` | 抗议B2 | `webm/poke_warn_b_v2.webm` |
| `P07` | 抗议B4 | `webm/poke_warn_b_v4.webm` |
| `P08` | 抗议C1 | `webm/poke_warn_c_v1.webm` |
| `P09` | 迷糊学猫 | `webm/poke_warn_c_v3.webm` |
| `P10` | 抗议C4 | `webm/poke_warn_c_v4.webm` |
| `P11` | 挑衅A1 | `webm/taunt_a_v1.webm` |
| `P12` | 挑衅A2 | `webm/taunt_a_v2.webm` |
| `P13` | 挑衅A3 | `webm/taunt_a_v3.webm` |
| `P14` | 挑衅A4 | `webm/taunt_a_v4.webm` |
| `P15` | 挑衅B1 | `webm/taunt_b_v1.webm` |
| `P16` | 挑衅B2 | `webm/taunt_b_v2.webm` |
| `P17` | 挑衅B3 | `webm/taunt_b_v3.webm` |
| `P18` | 挑衅B4 | `webm/taunt_b_v4.webm` |
| `P19` | 醉萌招手 | `webm/taunt_c_v1.webm` |
| `P20` | 醉笑摇臂 | `webm/taunt_c_v2.webm` |
| `P21` | 挑衅C4 | `webm/taunt_c_v4.webm` |

## T 组 · 专注 / 礼仪 / 吧台 / 彩蛋（已用 27 个，下次新增从 `T28` 起排）

| 永久编号 | 右上角短标 | WebM 资产路径 |
| :--- | :--- | :--- |
| `T01` | 专注1 | `webm/focus_a_v1.webm` |
| `T02` | 专注2 | `webm/focus_a_v2.webm` |
| `T03` | 专注3 | `webm/focus_a_v3.webm` |
| `T04` | 专注4 | `webm/focus_a_v4.webm` |
| `T05` | 鞠躬 | `webm/bow_a.webm` |
| `T06` | 双指A | `webm/yes_a.webm` |
| `T07` | 双指B | `webm/yes_b.webm` |
| `T08` | 双指C | `webm/yes_c.webm` |
| `T09` | 提议A | `webm/suggest_a.webm` |
| `T10` | 提议B | `webm/suggest_b.webm` |
| `T11` | 提议C | `webm/suggest_c.webm` |
| `T12` | 点头A | `webm/cheer_nod_a.webm` |
| `T13` | 点头B | `webm/cheer_nod_b.webm` |
| `T14` | 微醺胜利 | `webm/victory_b_claw.webm` |
| `T15` | 洗牌1 | `webm/shuffle_b_v1.webm` |
| `T16` | 洗牌2 | `webm/shuffle_b_v2.webm` |
| `T17` | 洗牌3 | `webm/shuffle_b_v3.webm` |
| `T18` | 掌眼彩蛋 | `webm/palm_anomaly_a.webm` |
| `T19` | 绵羊发呆 | `webm/sheep_daze.webm` |
| `T20` | 点头A入 | `webm/cheer_nod_a_in.webm` |
| `T21` | 点头A出 | `webm/cheer_nod_a_out.webm` |
| `T22` | 弹耳B入 | `webm/idle_b_b1_in.webm` |
| `T23` | 弹耳B出 | `webm/idle_b_b1_out.webm` |
| `T24` | 举拳B入 | `webm/idle_b_b2_in.webm` |
| `T25` | 举拳B出 | `webm/idle_b_b2_out.webm` |
| `T26` | 点头B入 | `webm/cheer_nod_b_in.webm` |
| `T27` | 点头B出 | `webm/cheer_nod_b_out.webm` |

## V 组 · 特效与本体变身 VFX（已用 4 个，下次新增从 `V05` 起排）

| 永久编号 | 右上角短标 | WebM 资产路径 |
| :--- | :--- | :--- |
| `V01` | 酒雾云 | `webm/vfx_alcohol_puff.webm` |
| `V02` | 烂醉黑影 | `webm/vfx_shadow_c.webm` |
| `V03` | 摇滚手 | `webm/vfx_rockhand_c.webm` |
| `V04` | 抛杯 | `webm/vfx_shotjuggle_c.webm` |
