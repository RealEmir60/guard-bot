const fs = require('fs');
const http = require('http');
const {
  Client, GatewayIntentBits, Events, SlashCommandBuilder: Slash, PermissionFlagsBits: P,
  AuditLogEvent: A, EmbedBuilder, ChannelType, MessageFlags,
} = require('discord.js');
const { joinVoiceChannel, getVoiceConnection, entersState, VoiceConnectionStatus: VS } = require('@discordjs/voice');

const { TOKEN, OWNER_IDS = '', YONETICI_ROL_ID = '', GUVENLI_ID = '', GUVENLI_ROL = '', PORT = 3000 } = process.env;
if (!TOKEN) throw new Error('TOKEN ortam değişkeni eksik!');

// Render web servisi için basit HTTP sunucusu
http.createServer((_, res) => res.end('Guard bot aktif')).listen(PORT);

/* ---------- Ayarlar ---------- */
const DEFAULTS = {
  log: null, voice: null, whitelist: [], badWords: [],
  guard: true, link: true, spam: true, caps: false, raid: true, punish: 'rolal', minAge: 0,
};
let db = {};
try { db = JSON.parse(fs.readFileSync('data.json')); }
catch { try { db = JSON.parse(process.env.SETTINGS_JSON || '{}'); } catch { console.error('SETTINGS_JSON bozuk'); } }
const cfg = (id) => (db[id] = { ...structuredClone(DEFAULTS), ...db[id] });
const save = () => fs.writeFileSync('data.json', JSON.stringify(db));
const ids = (v) => v.split(',').map((s) => s.trim()).filter(Boolean);

const client = new Client({
  presence: { activities: [{ name: 'Beyazatlı Family', state: 'Beyazatlı Family', type: 4 }] }, // 4 = özel durum
  intents: ['Guilds', 'GuildMembers', 'GuildModeration', 'GuildMessages', 'MessageContent', 'GuildVoiceStates', 'GuildWebhooks']
    .map((i) => GatewayIntentBits[i]),
});

const safeRoles = ids(GUVENLI_ROL);
const isOwner = (g, id) => id === g.ownerId || ids(OWNER_IDS).includes(id);
// ignore: kişinin kendine yeni verdiği roller onu korumaz
const trusted = (g, id, ignore = []) => id === client.user.id || isOwner(g, id)
  || ids(GUVENLI_ID).includes(id) || cfg(g.id).whitelist.includes(id)
  || !!g.members.cache.get(id)?.roles.cache.some((r) => safeRoles.includes(r.id) && !ignore.includes(r.id));

async function log(guild, title, text, color = 0xed4245) {
  const ch = guild.channels.cache.get(cfg(guild.id).log);
  await ch?.send({ embeds: [new EmbedBuilder().setTitle(title).setDescription(text).setColor(color).setTimestamp()] }).catch(() => {});
}

/* ---------- Guard ---------- */
async function punish(guild, userId, reason) {
  const m = await guild.members.fetch(userId).catch(() => null);
  const mode = cfg(guild.id).punish;
  try {
    if (mode === 'ban' || m?.user.bot) await guild.members.ban(userId, { reason });
    else if (mode === 'kick') await m?.kick(reason);
    else if (m) await m.roles.set(m.roles.cache.filter((r) => r.managed), reason);
    await log(guild, '🛡️ Koruma tetiklendi', `<@${userId}>: ${reason}`);
  } catch {
    await log(guild, '⚠️ Cezalandıramadım', `<@${userId}>: ${reason}\nBot rolünü en üste taşıyın!`);
  }
}

const deleted = new Map();
client.on(Events.ChannelDelete, (c) => deleted.set(c.id, {
  name: c.name, type: c.type, parent: c.parentId, topic: c.topic ?? undefined, nsfw: c.nsfw,
  position: c.rawPosition, bitrate: c.bitrate, userLimit: c.userLimit,
  permissionOverwrites: c.permissionOverwrites?.cache.map((o) => ({ id: o.id, type: o.type, allow: o.allow.bitfield, deny: o.deny.bitfield })),
}));
client.on(Events.GuildRoleDelete, (r) => deleted.set(r.id, {
  role: { name: r.name, colors: r.colors, hoist: r.hoist, mentionable: r.mentionable, permissions: r.permissions, position: r.rawPosition },
  members: r.guild.members.cache.filter((m) => m._roles.includes(r.id)).map((m) => m.id),
}));

const WATCH = {
  [A.ChannelCreate]: 'Kanal açma', [A.ChannelDelete]: 'Kanal silme', [A.ChannelUpdate]: 'Kanal düzenleme',
  [A.RoleCreate]: 'Rol açma', [A.RoleDelete]: 'Rol silme', [A.RoleUpdate]: 'Rol düzenleme',
  [A.MemberBanAdd]: 'İzinsiz ban', [A.MemberKick]: 'İzinsiz kick', [A.BotAdd]: 'İzinsiz bot ekleme',
  [A.WebhookCreate]: 'Webhook açma', [A.GuildUpdate]: 'Sunucu ayarı değiştirme', [A.MemberRoleUpdate]: 'Yetkili rol verme',
};
const DANGER = [P.Administrator, P.ManageGuild, P.ManageRoles, P.ManageChannels, P.BanMembers, P.KickMembers, P.ManageWebhooks];
const isDanger = (r) => r && DANGER.some((p) => r.permissions.has(p));

client.on(Events.GuildAuditLogEntryCreate, async (e, guild) => {
  const { action, executorId, targetId } = e;
  if (!cfg(guild.id).guard || !WATCH[action] || !executorId) return;
  await guild.members.fetch(executorId).catch(() => null);

  const newRoles = action === A.MemberRoleUpdate ? e.changes.find((c) => c.key === '$add')?.new ?? [] : [];
  // Biri güvenli rolü kendine verirse, o rol onu korumaz
  const ignore = executorId === targetId ? newRoles.map((r) => r.id) : [];
  if (trusted(guild, executorId, ignore)) return;

  const added = newRoles.filter((r) => safeRoles.includes(r.id) || isDanger(guild.roles.cache.get(r.id)));
  if (action === A.MemberRoleUpdate && !added.length) return;
  await punish(guild, executorId, WATCH[action]);
  await new Promise((r) => setTimeout(r, 1000)); // silme olayının gelmesini bekle
  const old = deleted.get(targetId);
  try {
    if (action === A.ChannelDelete && old) await guild.channels.create(old);
    if (action === A.ChannelCreate) await guild.channels.cache.get(targetId)?.delete();
    if (action === A.RoleCreate) await guild.roles.cache.get(targetId)?.delete();
    if (action === A.RoleDelete && old) {
      const role = await guild.roles.create(old.role);
      for (const id of old.members) await guild.members.cache.get(id)?.roles.add(role).catch(() => {});
      if (safeRoles.includes(targetId)) {
        await log(guild, '⚠️ Güvenli rol silindi', `Rol geri açıldı. GUVENLI_ROL içindeki eski ID yerine yaz: ${role.id}`);
      }
    }
    if (action === A.MemberBanAdd) await guild.members.unban(targetId);
    if (action === A.BotAdd) await guild.members.ban(targetId, { reason: 'İzinsiz bot' });
    if (action === A.WebhookCreate) await (await client.fetchWebhook(targetId)).delete();
    if (added.length) await (await guild.members.fetch(targetId)).roles.remove(added.map((r) => r.id));
  } catch (err) { await log(guild, '⚠️ Geri alınamadı', `${WATCH[action]}: ${err.message}`); }
});

/* ---------- Mesaj ve raid koruması ---------- */
const spam = new Map(), joins = new Map();
async function filter(msg) {
  if (!msg.guild || msg.author.bot || !msg.member) return;
  const c = cfg(msg.guild.id), t = msg.content;
  if (trusted(msg.guild, msg.author.id) || msg.member.permissions.has(P.ManageMessages)) return;
  const key = msg.guild.id + msg.author.id, now = Date.now();
  const recent = [...(spam.get(key) ?? []).filter((x) => now - x < 5000), now];
  spam.set(key, recent);
  const letters = t.replace(/[^\p{L}]/gu, '');
  let why;
  if (c.link && /(https?:\/\/|discord\.gg\/|discord(app)?\.com\/invite)/i.test(t)) why = 'Link/davet yasak';
  else if (c.badWords.some((w) => t.toLocaleLowerCase('tr').split(/[^\p{L}\p{N}]+/u).includes(w))) why = 'Yasaklı kelime';
  else if (msg.mentions.users.size > 5 || msg.mentions.everyone) why = 'Toplu etiket';
  else if (c.caps && letters.length > 10 && letters === letters.toLocaleUpperCase('tr')) why = 'Büyük harf';
  else if (c.spam && recent.length > 5) why = 'Spam';
  if (!why) return;
  await msg.delete().catch(() => {});
  if (why === 'Spam' || why === 'Toplu etiket') await msg.member.timeout(5 * 60_000, why).catch(() => {});
  await log(msg.guild, '🚫 Mesaj engellendi', `${msg.author} (${msg.channel}): ${why}`);
}
client.on(Events.MessageCreate, filter);
client.on(Events.MessageUpdate, (_, m) => filter(m));

client.on(Events.GuildMemberAdd, async (m) => {
  const c = cfg(m.guild.id), now = Date.now();
  if (m.user.bot || trusted(m.guild, m.id)) return;
  if (c.minAge && now - m.user.createdTimestamp < c.minAge * 864e5) {
    await m.kick('Hesap çok yeni').catch(() => {});
    return log(m.guild, '👶 Yeni hesap atıldı', `${m.user.tag}`);
  }
  const list = [...(joins.get(m.guild.id) ?? []).filter((x) => now - x < 10_000), now];
  joins.set(m.guild.id, list);
  if (c.raid && list.length > 8) {
    await m.timeout(60 * 60_000, 'Raid koruması').catch(() => {});
    await log(m.guild, '🚨 Raid şüphesi', `${m} 1 saat susturuldu.`);
  }
});

/* ---------- Ses ---------- */
function joinVoice(channel) {
  getVoiceConnection(channel.guild.id)?.destroy();
  const con = joinVoiceChannel({ channelId: channel.id, guildId: channel.guild.id, adapterCreator: channel.guild.voiceAdapterCreator, selfDeaf: true, selfMute: true });
  con.on('error', (e) => console.error('Ses:', e.message));
  con.on(VS.Disconnected, async () => {
    try { await Promise.race([entersState(con, VS.Signalling, 5000), entersState(con, VS.Connecting, 5000)]); }
    catch {
      if (con.state.status !== VS.Destroyed) con.destroy();
      setTimeout(() => {
        const ch = channel.guild.channels.cache.get(cfg(channel.guild.id).voice);
        if (ch && !getVoiceConnection(ch.guild.id)) joinVoice(ch);
      }, 10_000);
    }
  });
}

/* ---------- Komutlar ---------- */
const commands = [], run = {};
function cmd(name, desc, perm, build, fn) {
  const s = new Slash().setName(name).setDescription(desc).setContexts(0);
  if (perm) s.setDefaultMemberPermissions(perm);
  build?.(s);
  commands.push(s.toJSON());
  run[name] = fn;
}
const user = (s) => s.addUserOption((o) => o.setName('kullanici').setDescription('Kullanıcı').setRequired(true));

// YONETICI_ROL_ID rolündekiler veya sahipler
const adminOnly = (i) => {
  if (!isOwner(i.guild, i.user.id) && !i.member.roles.cache.some((r) => ids(YONETICI_ROL_ID).includes(r.id)))
    throw new Error('Bu komutu sadece yönetici rolündekiler kullanabilir.');
};
// Yalnızca sahip / OWNER_IDS
const ownerOnly = (i) => { if (!isOwner(i.guild, i.user.id)) throw new Error('Sadece sunucu sahibi kullanabilir.'); };

cmd('yardim', 'Komut listesi', null, null, () => commands.map((c) => `\`/${c.name}\` ${c.description}`).join('\n'));
cmd('ping', 'Gecikme', null, null, () => `🏓 ${client.ws.ping} ms`);
cmd('ses', 'Botu ses kanalına sok / çıkar', null, (s) => s
  .addSubcommand((c) => c.setName('katil').setDescription('Kanala katıl').addChannelOption((o) => o.setName('kanal').setDescription('Ses kanalı').setRequired(true).addChannelTypes(ChannelType.GuildVoice, ChannelType.GuildStageVoice)))
  .addSubcommand((c) => c.setName('ayril').setDescription('Kanaldan ayrıl')), (i) => {
  adminOnly(i);
  const c = cfg(i.guildId);
  if (i.options.getSubcommand() === 'ayril') { c.voice = null; save(); getVoiceConnection(i.guildId)?.destroy(); return '👋 Ayrıldım.'; }
  const ch = i.options.getChannel('kanal');
  if (!ch.joinable) throw new Error('O kanala bağlanma iznim yok.');
  c.voice = ch.id; save(); joinVoice(ch);
  return `🎧 ${ch} kanalına bağlanıyorum.`;
});
cmd('koruma', 'Koruma ayarları', P.Administrator, (s) => {
  for (const [n, d] of [['guard', 'Sunucu koruması'], ['link', 'Link engeli'], ['spam', 'Spam engeli'], ['caps', 'Büyük harf engeli'], ['raid', 'Raid koruması']])
    s.addBooleanOption((o) => o.setName(n).setDescription(d));
  s.addStringOption((o) => o.setName('ceza').setDescription('Guard cezası').addChoices(...[['Rolleri al', 'rolal'], ['At', 'kick'], ['Yasakla', 'ban']].map(([name, value]) => ({ name, value }))));
  s.addIntegerOption((o) => o.setName('hesap-yasi').setDescription('Minimum gün (0 = kapalı)').setMinValue(0));
  s.addChannelOption((o) => o.setName('log').setDescription('Log kanalı').addChannelTypes(ChannelType.GuildText));
}, (i) => {
  ownerOnly(i);
  const c = cfg(i.guildId), o = i.options;
  for (const k of ['guard', 'link', 'spam', 'caps', 'raid']) c[k] = o.getBoolean(k) ?? c[k];
  c.punish = o.getString('ceza') ?? c.punish;
  c.minAge = o.getInteger('hesap-yasi') ?? c.minAge;
  c.log = o.getChannel('log')?.id ?? c.log;
  save();
  const view = ['log', 'voice', 'guard', 'link', 'spam', 'caps', 'raid', 'punish', 'minAge'];
  return '⚙️ Ayarlar:\n' + view.map((k) => `${k}: ${c[k]}`).join('\n');
});
cmd('guvenli', 'Güvenli listeye ekle/çıkar', P.Administrator, user, (i) => {
  ownerOnly(i);
  const c = cfg(i.guildId), id = i.options.getUser('kullanici').id, had = c.whitelist.includes(id);
  c.whitelist = had ? c.whitelist.filter((x) => x !== id) : [...c.whitelist, id]; save();
  return `<@${id}> güvenli listeden ${had ? 'çıkarıldı' : '— eklendi'}.`;
});
cmd('kelime', 'Yasaklı kelime ekle/çıkar', P.Administrator, (s) => s.addStringOption((o) => o.setName('kelime').setDescription('Kelime').setRequired(true)), (i) => {
  ownerOnly(i);
  const c = cfg(i.guildId), w = i.options.getString('kelime').toLocaleLowerCase('tr'), had = c.badWords.includes(w);
  c.badWords = had ? c.badWords.filter((x) => x !== w) : [...c.badWords, w]; save();
  return had ? 'Çıkarıldı.' : 'Eklendi.';
});
cmd('yedek', 'Ayarları SETTINGS_JSON için dışa aktar', P.Administrator, null, async (i) => {
  ownerOnly(i);
  await i.editReply({ files: [{ attachment: Buffer.from(JSON.stringify({ [i.guildId]: cfg(i.guildId) })), name: 'settings.json' }] });
});

const card = (i, text, color = 0x5865f2) => new EmbedBuilder()
  .setColor(color)
  .setAuthor({ name: i.guild.name, iconURL: i.guild.iconURL() ?? undefined })
  .setDescription(text.slice(0, 4096))
  .setFooter({ text: `${i.user.tag} kullandı • /${i.commandName}`, iconURL: i.user.displayAvatarURL() })
  .setTimestamp();

client.on(Events.InteractionCreate, async (i) => {
  if (!i.isChatInputCommand() || !i.inGuild()) return;
  try {
    await i.deferReply(i.commandName === 'yedek' ? { flags: MessageFlags.Ephemeral } : {});
    const out = await run[i.commandName]?.(i);
    if (out) await i.editReply({ embeds: [card(i, out)] });
  } catch (err) {
    // Hata mesajını sadece komutu kullanan görür
    await i.deleteReply().catch(() => {});
    await i.followUp({ embeds: [card(i, `❌ ${err.message}`, 0xed4245)], flags: MessageFlags.Ephemeral }).catch(() => {});
  }
});

const setup = (g) => g.commands.set(commands).catch((e) => console.error(e.message));
client.on(Events.GuildCreate, setup);
client.once(Events.ClientReady, async () => {
  console.log(`${client.user.tag} hazır`);
  for (const g of client.guilds.cache.values()) {
    await setup(g);
    await g.members.fetch().catch(() => {});
    const ch = g.channels.cache.get(cfg(g.id).voice);
    if (ch) joinVoice(ch);
  }
});
// Ses nöbetçisi: bot kanalda değilse dakikada bir geri sokar
setInterval(() => {
  if (!client.isReady()) return;
  for (const g of client.guilds.cache.values()) {
    const ch = g.channels.cache.get(cfg(g.id).voice);
    if (!ch) continue;
    const state = getVoiceConnection(g.id)?.state.status;
    if (!state || state === VS.Disconnected || g.members.me?.voice.channelId !== ch.id) joinVoice(ch);
  }
}, 60_000);

process.on('unhandledRejection', (e) => console.error(e));
client.login(TOKEN);
