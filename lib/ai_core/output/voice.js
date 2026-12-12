import cfg from "../../config/config.js"
import { collectApiKeys } from "../llm/api-keys.js"
import { available as isAvailable, synthesize, voiceModels } from "./tts/index.js"

/** 当前选择的语音服务商是否填写了 API Key */
export function hasKeys(config = cfg) {
  const vcfg = config?.aigc?.voice || {}
  const models = voiceModels(vcfg)
  const name = vcfg.model_config || models[0]?.name
  const model = models.find(item => item.name === name)
  return collectApiKeys(model || {}, {}).length > 0
}

/** 当前配置是否有可用的语音合成服务 */
export function available(config = cfg) {
  return isAvailable(config)
}

/** 语音白名单：群聊命中群号，或任意会话命中 QQ 号即可；两项都未配置时所有人可用
 *  旁听模式只看群环境，不看触发用户的 QQ */
export function allowed(event, config = cfg) {
  const vcfg = config?.aigc?.voice || {}
  const groups = (Array.isArray(vcfg.group_whitelist) ? vcfg.group_whitelist : []).map(item => String(item))
  const users = (Array.isArray(vcfg.qq_whitelist) ? vcfg.qq_whitelist : []).map(item => String(item))
  if (!groups.length && !users.length) return true
  const gid = event?.group_id == null ? "" : String(event.group_id)
  if (event?._ambient) {
    if (!groups.length) return true
    return !!event?.isGroup && !!gid && groups.includes(gid)
  }
  const uid = event?.user_id == null ? "" : String(event.user_id)
  if (uid && users.includes(uid)) return true
  return !!event?.isGroup && !!gid && groups.includes(gid)
}

/** 按 aigc.voice.model_config 选择语音模型，返回音频 URL 或本地文件路径 */
async function tts(text, config = cfg) {
  return synthesize(text, config)
}

export default { tts, available, hasKeys, allowed }
