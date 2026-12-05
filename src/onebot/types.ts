/**
 * types.ts —— OneBot v11 协议类型定义（本项目用到的子集）
 * 覆盖：消息段 Segment、消息发送者 Sender、消息事件 MessageEvent、
 * 入群通知 GroupIncreaseEvent、心跳 HeartbeatEvent、任意事件 OneBotEvent、
 * action 调用响应 ActionResponse，以及对应的类型守卫。
 *
 * 约定：字段按 OneBot v11 规范声明；Segment.data 保持 Record<string, unknown>——
 * 不同段类型的字段不同，具体取值由使用处按需解析（见 message.ts）。
 * 本文件除几个类型守卫外不含运行时逻辑，不依赖其它模块。
 * 其余事件（生命周期 meta_event、其它 notice 等）都只保证 post_type，落在 OneBotEvent 的宽松分支。
 */

/** 单条消息段：OneBot 的「数组格式」消息由多个段按顺序拼接而成。 */
export type Segment = {
  /** 段类型：text / at / image / face / mface / reply / markdown 等。 */
  type: string;
  /** 段数据，字段随 type 而变（如 text 段为 { text }，at 段为 { qq, name? }）。 */
  data: Record<string, unknown>;
};

/** 消息发送者信息（OneBot v11 在消息事件的 sender 字段附带）。 */
export type Sender = {
  /** 发送者 QQ 号。 */
  user_id: number;
  /** 昵称；不在群聊、没有群名片时的显示名。 */
  nickname?: string;
  /** 群名片；群聊中优先于 nickname 显示。 */
  card?: string;
  /** 群内角色：owner（群主）/ admin（管理员）/ member（普通成员）。 */
  role?: string;
};

/**
 * 消息事件：一条收/发到的新消息。
 * message_type 区分群聊与私聊，group_id 仅群聊存在；message 可能是段数组或字符串，
 * 本项目 NotRainMeow 配置为数组格式（messageFormat=array），字符串形式只作兜底（见 message.ts 的 toSegments）。
 */
export type MessageEvent = {
  /** 事件类型，固定为 "message"。 */
  post_type: "message";
  /** 消息来源：private 私聊 / group 群聊。 */
  message_type: "private" | "group";
  /** 子类型（如私聊的 friend/group、群聊的 normal/anonymous）。 */
  sub_type?: string;
  /** 消息 ID：回复引用与撤回都靠它。 */
  message_id: number;
  /** 发送者 QQ 号。 */
  user_id: number;
  /** 群号；仅群聊消息存在。 */
  group_id?: number;
  /** 收到该事件的 bot 自身 QQ 号。 */
  self_id: number;
  /** 事件时间（Unix 秒）。 */
  time: number;
  /** 消息内容：段数组或原始字符串（本项目以数组为准）。 */
  message: Segment[] | string;
  /** 未转换的原始消息文本（CQ 码原文）。 */
  raw_message?: string;
  /** 发送者信息。 */
  sender?: Sender;
};

/**
 * 群成员增加通知事件（OneBot notice/group_increase）：有成员加入群时由后端推送。
 * sub_type 为 approve（管理员同意加群）/ invite（被邀请）；operator_id 是批准或邀请的人。
 * 只保留入群欢迎用到的字段。
 */
export type GroupIncreaseEvent = {
  /** 事件类型，固定为 "notice"。 */
  post_type: "notice";
  /** 通知类型，固定为 "group_increase"。 */
  notice_type: "group_increase";
  /** 子类型：approve / invite 等。 */
  sub_type?: string;
  /** 发生入群的群号。 */
  group_id: number;
  /** 新入群的成员 QQ 号。 */
  user_id: number;
  /** 批准/邀请入群的操作者 QQ 号。 */
  operator_id?: number;
  /** 收到该事件的 bot 自身 QQ 号。 */
  self_id: number;
  /** 事件时间（Unix 秒）。 */
  time?: number;
};

/**
 * notice/bot_status：NotRainMeow 推送的 QQ 账号登录态变化，是告警 L2 的权威信号。
 * 形如 {post_type:"notice",notice_type:"bot_status",sub_type:"online"|"offline",user_id:self_id}。
 */
export type BotStatusEvent = {
  /** 事件类型，固定为 "notice"。 */
  post_type: "notice";
  /** 通知类型，固定为 "bot_status"。 */
  notice_type: "bot_status";
  /** 登录态：online 上线 / offline 离线。 */
  sub_type: "online" | "offline";
  /** 该账号的 QQ 号（即 bot 自己）。 */
  user_id: number;
  /** 事件时间（Unix 秒），可选。 */
  time?: number;
};

/**
 * meta_event/heartbeat：NotRainMeow 的 status.online 表示实例生命周期，并非 QQ 登录态
 * （登录态请看 notice/bot_status）。默认每 30s 推一次；本仓库只用它做 liveness。
 * interval 是事件自报的心跳间隔（毫秒）。
 */
export type HeartbeatEvent = {
  post_type: "meta_event";
  meta_event_type: "heartbeat";
  self_id: number;
  interval?: number;
  status?: { online?: boolean; good?: boolean };
  [key: string]: unknown;
};

/**
 * 任意 OneBot 事件：除消息事件外的所有事件（meta_event 生命周期/心跳、notice 等）
 * 只保证 post_type，其余字段保持宽松；上层用 isMessageEvent / isGroupIncreaseEvent /
 * isHeartbeatEvent 筛出所需事件。
 */
export type OneBotEvent =
  | MessageEvent
  | {
      post_type: string;
      self_id?: number;
      meta_event_type?: string;
      [key: string]: unknown;
    };

/**
 * action 调用的响应；data 的类型随 action 而定，由调用方用泛型参数指定。
 * 失败判定见 client.ts 的 onRaw：status 非 ok 或 retcode ≠ 0 均算失败。
 */
export type ActionResponse<T = unknown> = {
  /** 调用状态：ok 成功 / failed 失败 / async 异步（本项目按成功与失败两类处理）。 */
  status: "ok" | "failed" | "async";
  /** 返回码：0 成功，非 0 为具体错误码（如 1401）。 */
  retcode: number;
  /** 响应数据，结构随 action 而定。 */
  data: T;
  /** 失败描述；不同 OneBot 实现填充的字段不同（client.ts 按 wording/message/msg 依次回退）。 */
  message?: string;
  /** 失败描述别名，同 message。 */
  msg?: string;
  /** 失败描述别名，同 message。 */
  wording?: string;
  /** 请求时携带的 echo；响应把它原样带回，用于匹配发起方。 */
  echo?: string;
};

/**
 * 类型守卫：从任意事件中筛出消息事件（供 index.ts 过滤）。
 * 要求 post_type 为 "message"、message_type 为 private/group 且 message_id 是数字，
 * 心跳/生命周期等其它事件都会被排除。
 */
export function isMessageEvent(event: OneBotEvent): event is MessageEvent {
  return (
    event.post_type === "message" &&
    (event.message_type === "private" || event.message_type === "group") &&
    typeof event.message_id === "number"
  );
}

/**
 * 类型守卫：从任意事件中筛出「新成员入群」通知（供 index.ts 过滤）。
 * 要求 post_type 为 "notice"、notice_type 为 "group_increase"，且 group_id/user_id 是数字，
 * 避免脏事件进入入群欢迎流程。
 */
export function isGroupIncreaseEvent(event: OneBotEvent): event is GroupIncreaseEvent {
  return (
    event.post_type === "notice" &&
    event.notice_type === "group_increase" &&
    typeof event.group_id === "number" &&
    typeof event.user_id === "number"
  );
}

/**
 * 类型守卫：从任意事件中筛出账号登录态通知（notice/bot_status，供 index.ts 转交离线告警）。
 * 要求 post_type 为 "notice"、notice_type 为 "bot_status"，且 sub_type 只能是 online / offline；
 * 字段缺失或取值异常一律不认，避免脏事件误判登录态。
 */
export function isBotStatusEvent(event: OneBotEvent): event is BotStatusEvent {
  return (
    event.post_type === "notice" &&
    event.notice_type === "bot_status" &&
    (event.sub_type === "online" || event.sub_type === "offline")
  );
}

/**
 * 类型守卫：从任意事件中筛出心跳（供 index.ts 转交离线告警做 liveness）。
 * 只判两个类型字段；status.online 不再作为登录态依据。
 */
export function isHeartbeatEvent(event: OneBotEvent): event is HeartbeatEvent {
  return event.post_type === "meta_event" && event.meta_event_type === "heartbeat";
}
