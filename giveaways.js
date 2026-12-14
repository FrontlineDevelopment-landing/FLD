// Giveaways (loaded by index.js, same bot as the tickets)
// /giveaway start  prize, duration (30m, 2h, 1d12h...), winners, [channel] [required role] [details] [ping]
// /giveaway end | reroll | cancel <message id>      /giveaway list
// Players click 🎉 Enter (click again to leave). Winners are picked at random when the time runs out.
// Who can run giveaways: config.json "moderation.permissions.giveaway" (default Admin+).
// Saved in giveaways.json next to tickets.json, so giveaways keep running after a restart.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  EmbedBuilder, SlashCommandBuilder, ChannelType, MessageFlags, Events, ActionRowBuilder, ButtonBuilder, ButtonStyle,
} = require('discord.js');

const EPHEMERAL = MessageFlags.Ephemeral;
const COLOR = 0xf1c40f;
const ENDED_COLOR = 0x95a5a6;

module.exports = function setupGiveaways(client, config, dataDir, moderation) {
  // ---------------------------------------------------------------------------------------------
  // SAVED DATA (giveaways.json next to tickets.json)
  // ---------------------------------------------------------------------------------------------
  const FILE = path.join(dataDir, 'giveaways.json');
  let data = { giveaways: {} }; // message id -> giveaway
  try { data = Object.assign(data, JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch { /* first start */ }
  function save() {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(FILE + '.tmp', JSON.stringify(data, null, 2));
    fs.renameSync(FILE + '.tmp', FILE);
  }

  const canRun = (member) => moderation.can(member, 'giveaway');

  // "30m", "2h", "1d12h", "1w" -> ms (null if it can't be read)
  function parseDuration(text) {
    const s = String(text || '').toLowerCase().replace(/\s+/g, '');
    if (!/^(\d+(s|m|h|d|w))+$/.test(s)) return null;
    const unit = { s: 1000, m: 60000, h: 3600000, d: 86400000, w: 604800000 };
    let ms = 0;
    for (const [, n, u] of s.matchAll(/(\d+)(s|m|h|d|w)/g)) ms += Number(n) * unit[u];
    return ms;
  }

  // ---------------------------------------------------------------------------------------------
  // MESSAGES
  // ---------------------------------------------------------------------------------------------
  function giveawayEmbed(g) {
    const ended = !!g.endedAt;
    const lines = [];
    if (g.details) lines.push(g.details, '');
    if (ended) {
      lines.push(g.cancelled ? '**Cancelled**' : `**Winner${g.winners.length === 1 ? '' : 's'}:** ${g.winners.length ? g.winners.map((id) => `<@${id}>`).join(', ') : 'Nobody entered'}`);
      lines.push(`**Ended:** <t:${Math.floor(g.endedAt / 1000)}:R>`);
    } else {
      lines.push(`Click **🎉 Enter** to join! (click again to leave)`);
      lines.push(`**Ends:** <t:${Math.floor(g.endsAt / 1000)}:R> (<t:${Math.floor(g.endsAt / 1000)}:f>)`);
    }
    lines.push(`**Winners:** ${g.winnerCount}`);
    if (g.requiredRoleId) lines.push(`**Must have:** <@&${g.requiredRoleId}>`);
    lines.push(`**Hosted by:** <@${g.hostId}>`);
    return new EmbedBuilder().setColor(ended ? ENDED_COLOR : COLOR)
      .setTitle(`🎉 ${g.prize}`)
      .setDescription(lines.join('\n'))
      .setFooter({ text: `${g.entrants.length} entr${g.entrants.length === 1 ? 'y' : 'ies'} • ${config.serverName} Giveaways` })
      .setTimestamp(ended ? g.endedAt : g.endsAt);
  }
  function giveawayButtons(g) {
    return [new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('giveaway:enter').setLabel(`Enter (${g.entrants.length})`).setEmoji('🎉')
        .setStyle(ButtonStyle.Success).setDisabled(!!g.endedAt),
    )];
  }

  async function fetchMessage(g) {
    const ch = await client.channels.fetch(g.channelId).catch(() => null);
    return ch ? ch.messages.fetch(g.messageId).catch(() => null) : null;
  }

  // entry count on the button: edited at most every 5 seconds per giveaway (busy giveaways = lots of clicks)
  const pending = new Map();
  function refreshSoon(g) {
    if (pending.has(g.messageId)) return;
    pending.set(g.messageId, setTimeout(async () => {
      pending.delete(g.messageId);
      if (g.endedAt) return;
      const msg = await fetchMessage(g);
      if (msg) await msg.edit({ embeds: [giveawayEmbed(g)], components: giveawayButtons(g) }).catch(() => {});
    }, 5000));
  }

  // ---------------------------------------------------------------------------------------------
  // PICKING WINNERS
  // ---------------------------------------------------------------------------------------------
  // random winners who are still in the server (and still have the required role), never the same person twice
  async function pickWinners(g, count, exclude = []) {
    const guild = await client.guilds.fetch(config.guildId).catch(() => null);
    const pool = g.entrants.filter((id) => !exclude.includes(id));
    const winners = [];
    while (pool.length && winners.length < count) {
      const [id] = pool.splice(crypto.randomInt(pool.length), 1);
      const member = guild ? await guild.members.fetch(id).catch(() => null) : null;
      if (!member) continue;
      if (g.requiredRoleId && !member.roles.cache.has(g.requiredRoleId)) continue;
      winners.push(id);
    }
    return winners;
  }

  async function endGiveaway(g, { cancelled = false } = {}) {
    if (g.endedAt) return;
    g.endedAt = Date.now();
    g.cancelled = cancelled;
    g.winners = cancelled ? [] : await pickWinners(g, g.winnerCount);
    save();
    const timer = pending.get(g.messageId);
    if (timer) { clearTimeout(timer); pending.delete(g.messageId); }
    const msg = await fetchMessage(g);
    if (!msg) return;
    await msg.edit({ embeds: [giveawayEmbed(g)], components: giveawayButtons(g) }).catch(() => {});
    if (cancelled) return;
    const text = g.winners.length
      ? `🎉 Congratulations ${g.winners.map((id) => `<@${id}>`).join(', ')}! You won **${g.prize}**! Open a ticket to claim your prize.`
      : `Nobody entered the giveaway for **${g.prize}**, so there is no winner.`;
    await msg.reply({ content: text, allowedMentions: { users: g.winners } }).catch(() => {});
  }

  // check every 15 seconds for giveaways whose time is up (also catches ones that ended while the bot was offline)
  client.once(Events.ClientReady, () => {
    const tick = async () => {
      for (const g of Object.values(data.giveaways)) {
        if (!g.endedAt && Date.now() >= g.endsAt) await endGiveaway(g).catch((e) => console.warn('[giveaways] end failed:', e.message));
      }
      // forget giveaways that ended over 30 days ago (they can't be rerolled after that)
      let removed = false;
      for (const [id, g] of Object.entries(data.giveaways)) {
        if (g.endedAt && Date.now() - g.endedAt > 30 * 86400000) { delete data.giveaways[id]; removed = true; }
      }
      if (removed) save();
    };
    tick();
    setInterval(tick, 15000);
  });

  // ---------------------------------------------------------------------------------------------
  // COMMANDS
  // ---------------------------------------------------------------------------------------------
  const idOption = (s, what) => s.addStringOption((o) => o.setName('message_id').setDescription(`Message ID of the giveaway to ${what}`).setRequired(true));
  const commands = [
    new SlashCommandBuilder().setName('giveaway').setDescription('Run giveaways')
      .addSubcommand((s) => s.setName('start').setDescription('Start a giveaway')
        .addStringOption((o) => o.setName('prize').setDescription('What they win').setRequired(true).setMaxLength(200))
        .addStringOption((o) => o.setName('duration').setDescription('How long it runs: 30m, 2h, 1d, 1d12h, 1w').setRequired(true))
        .addIntegerOption((o) => o.setName('winners').setDescription('How many winners (default 1)').setMinValue(1).setMaxValue(20))
        .addChannelOption((o) => o.setName('channel').setDescription('Where to post it (default: this channel)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
        .addRoleOption((o) => o.setName('required_role').setDescription('Only people with this role can enter'))
        .addStringOption((o) => o.setName('details').setDescription('Extra info shown on the giveaway').setMaxLength(1000))
        .addRoleOption((o) => o.setName('ping').setDescription('Role to ping when it starts')))
      .addSubcommand((s) => idOption(s.setName('end').setDescription('End a giveaway now and pick the winners'), 'end'))
      .addSubcommand((s) => idOption(s.setName('reroll').setDescription('Pick new winner(s) for an ended giveaway'), 'reroll')
        .addIntegerOption((o) => o.setName('winners').setDescription('How many new winners (default 1)').setMinValue(1).setMaxValue(20)))
      .addSubcommand((s) => idOption(s.setName('cancel').setDescription('Cancel a giveaway without picking winners'), 'cancel'))
      .addSubcommand((s) => s.setName('list').setDescription('Giveaways that are running right now')),
  ];

  // accepts a message ID or a message link
  const findGiveaway = (text) => data.giveaways[(String(text || '').match(/(\d{15,25})\s*$/) || [])[1]];

  async function handle(interaction) {
    // ---- 🎉 Enter button (anyone)
    if (interaction.isButton()) {
      const g = data.giveaways[interaction.message.id];
      if (!g || g.endedAt) return interaction.reply({ content: 'This giveaway has ended.', flags: EPHEMERAL });
      const i = g.entrants.indexOf(interaction.user.id);
      if (i !== -1) {
        g.entrants.splice(i, 1);
        save();
        refreshSoon(g);
        return interaction.reply({ content: `You left the giveaway for **${g.prize}**. Click 🎉 again to re-enter.`, flags: EPHEMERAL });
      }
      if (g.requiredRoleId && !interaction.member.roles.cache.has(g.requiredRoleId)) {
        return interaction.reply({ content: `You need the <@&${g.requiredRoleId}> role to enter this giveaway.`, flags: EPHEMERAL });
      }
      g.entrants.push(interaction.user.id);
      save();
      refreshSoon(g);
      return interaction.reply({ content: `🎉 You're entered for **${g.prize}**! Good luck. (Click again to leave.)`, flags: EPHEMERAL });
    }

    // ---- /giveaway (staff)
    if (!canRun(interaction.member)) {
      return interaction.reply({ content: 'You don\'t have permission to run giveaways.', flags: EPHEMERAL });
    }
    const sub = interaction.options.getSubcommand();

    if (sub === 'start') {
      const ms = parseDuration(interaction.options.getString('duration'));
      if (!ms || ms < 10000) return interaction.reply({ content: 'I couldn\'t read that duration. Use something like `30m`, `2h`, `1d` or `1d12h`.', flags: EPHEMERAL });
      if (ms > 60 * 86400000) return interaction.reply({ content: 'Giveaways can run for 60 days at most.', flags: EPHEMERAL });
      const channel = interaction.options.getChannel('channel') || interaction.channel;
      const me = channel.guild.members.me;
      if (!channel.permissionsFor(me).has(['ViewChannel', 'SendMessages', 'EmbedLinks'])) {
        return interaction.reply({ content: `I can't post in ${channel}. Give me View Channel, Send Messages and Embed Links there.`, flags: EPHEMERAL });
      }
      const role = interaction.options.getRole('required_role');
      const ping = interaction.options.getRole('ping');
      const g = {
        messageId: null, channelId: channel.id, prize: interaction.options.getString('prize'),
        details: interaction.options.getString('details') || '', winnerCount: interaction.options.getInteger('winners') || 1,
        requiredRoleId: role ? role.id : null, hostId: interaction.user.id,
        startedAt: Date.now(), endsAt: Date.now() + ms, endedAt: null, cancelled: false, entrants: [], winners: [],
      };
      const msg = await channel.send({
        content: ping ? (ping.id === channel.guild.id ? '@everyone' : `<@&${ping.id}>`) : undefined,
        embeds: [giveawayEmbed(g)], components: giveawayButtons(g),
        allowedMentions: ping ? (ping.id === channel.guild.id ? { parse: ['everyone'] } : { roles: [ping.id] }) : { parse: [] },
      });
      g.messageId = msg.id;
      data.giveaways[msg.id] = g;
      save();
      return interaction.reply({ content: `✅ Giveaway started in ${channel}: ${msg.url}\nMessage ID (for end / reroll / cancel): \`${msg.id}\``, flags: EPHEMERAL });
    }

    if (sub === 'list') {
      const live = Object.values(data.giveaways).filter((g) => !g.endedAt).sort((a, b) => a.endsAt - b.endsAt);
      const e = new EmbedBuilder().setColor(COLOR).setTitle('🎉 Running giveaways')
        .setDescription(live.length
          ? live.map((g) => `**${g.prize}** in <#${g.channelId}> • ends <t:${Math.floor(g.endsAt / 1000)}:R> • ${g.entrants.length} entries\n-# ID: \`${g.messageId}\``).join('\n\n').slice(0, 4000)
          : 'No giveaways are running.');
      return interaction.reply({ embeds: [e], flags: EPHEMERAL });
    }

    const g = findGiveaway(interaction.options.getString('message_id'));
    if (!g) return interaction.reply({ content: 'I couldn\'t find a giveaway with that message ID. Use `/giveaway list` to see the IDs.', flags: EPHEMERAL });

    if (sub === 'end' || sub === 'cancel') {
      if (g.endedAt) return interaction.reply({ content: 'That giveaway has already ended.', flags: EPHEMERAL });
      await interaction.deferReply({ flags: EPHEMERAL });
      await endGiveaway(g, { cancelled: sub === 'cancel' });
      return interaction.editReply(sub === 'cancel' ? `Cancelled the giveaway for **${g.prize}**.` : `Ended the giveaway for **${g.prize}**.`);
    }

    if (sub === 'reroll') {
      if (!g.endedAt || g.cancelled) return interaction.reply({ content: g.cancelled ? 'That giveaway was cancelled.' : 'That giveaway is still running. Use `/giveaway end` first.', flags: EPHEMERAL });
      await interaction.deferReply({ flags: EPHEMERAL });
      const fresh = await pickWinners(g, interaction.options.getInteger('winners') || 1, g.winners);
      if (!fresh.length) return interaction.editReply('There is nobody left to pick. Every other entrant already won or left the server.');
      g.winners.push(...fresh);
      save();
      const msg = await fetchMessage(g);
      const text = `🎉 New winner${fresh.length === 1 ? '' : 's'} for **${g.prize}**: ${fresh.map((id) => `<@${id}>`).join(', ')}! Open a ticket to claim your prize.`;
      if (msg) {
        await msg.edit({ embeds: [giveawayEmbed(g)] }).catch(() => {});
        await msg.reply({ content: text, allowedMentions: { users: fresh } }).catch(() => {});
      }
      return interaction.editReply(`Rerolled: ${fresh.map((id) => `<@${id}>`).join(', ')}`);
    }
  }

  const handles = (interaction) => (interaction.isChatInputCommand() && interaction.commandName === 'giveaway')
    || (interaction.isButton() && interaction.customId === 'giveaway:enter');

  return { commands, handles, handle };
};
