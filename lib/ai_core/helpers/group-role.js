/** 群角色标识；加 group_ 前缀，避免与 bot_owner 混淆 */
const GROUP_ROLE = { owner: "group_owner", admin: "group_admin", member: "group_member" }

/** 协议端角色 → 提示词角色标识；未知角色回退到 fallback */
export function groupRole(role, fallback = "") {
  return GROUP_ROLE[role] || fallback
}
