/**
 * Global Configuration for WhatsApp MD Bot
 */

module.exports = {
    // Bot Owner Configuration
    ownerNumber: ['0833882383', '0683993925', '0840820712', '112365605486640'], // Add your number without + or spaces (e.g., 919876543210)
    ownerName: ['AG KAMI'], // Owner names corresponding to ownerNumber array
    contactNumber: '084 082 0712', // the human-readable number shown in "DM me here" copy
    
    // Bot Configuration
    botName: 'KAMI Bot Mini',
    prefix: '.',
    defaultCountryCode: '27', // Used when converting local numbers (e.g., 083... → 2783...)
    sessionName: 'session-business',
    sessionID: process.env.SESSION_ID || '',
    // Crew channel (Slammed Society) — used by .announce for forwarded-from branding.
        // NOTE: the Vanta webhook sends the Vanta channel explicitly and resolves its
        // invite code at send time; do not repurpose this field for the Vanta channel.
        newsletterJid: '120363399255608558@newsletter', // Newsletter JID for menu forwarding / Vanta notifications
    updateZipUrl: 'https://github.com/AGKAMI/KAMI-Bot/archive/refs/heads/main.zip', // URL to latest code zip for .update command
    
    // Sticker Configuration
    packname: 'KAMI Bot',
    
    // Bot Behavior
    selfMode: false, // Private mode - only owner can use commands
    buttonMode: true, // Enable interactive quick-reply buttons (falls back to text when off)
    bannerMode: true, // Send a branded image banner before every command (Telegram-style)
    autoRead: false,
    autoTyping: false,
    autoBio: false,
    autoSticker: false,
    autoReact: false,
    autoReactMode: 'bot', // set bot or all via cmd
    progressReactions: true, // staged command reactions: received -> generating -> done
    autoDownload: false,
    
    // Group Settings Defaults
    defaultGroupSettings: {
      antilink: false,
      antilinkAction: 'delete', // 'delete', 'kick', 'warn' (warn = warn 3 times then kick)
      antitag: false,
      antitagAction: 'delete',
      antiall: false, // Owner only - blocks all messages from non-admins
      antiviewonce: false,
      antibot: false,
      anticall: false, // Anti-call feature
      antigroupmention: false, // Anti-group mention feature
      antigroupmentionAction: 'delete', // 'delete', 'kick', 'warn' (warn 3 times then kick)
welcome: false,
      welcomeMessage: '----------\n*KAMI BOT*\n----------\n\n👋 *HOWZIT @user!*\n\n- 💀 You\'re member #memberCount\n- ⏰ Time: time\n\n📜 *GROUP RULES*\n- No spam\n- No illegal content\n- No toxic behavior\n- Follow admin instructions\n\n⚠️ _Violators will be removed, moegoe._\n----------',
      goodbye: false,
      goodbyeMessage: '----------\n*KAMI BOT*\n----------\n\n👋 *TOTSIENS @user!*\n\n- 💀 Member count: #memberCount\n\n_Go well, chommie._\n----------',
      antiSpam: false,
      antidelete: false,
      nsfw: false,
      detect: false,
      chatbot: false,
      autosticker: false, // Auto-convert images/videos to stickers
      rules: '', // Group rules text
      antiflood: false, // Anti-spam/flood protection
      antifloodLimit: 5, // Max messages in time window
      antifloodWindow: 10, // Time window in seconds
      antifloodAction: 'warn', // 'warn', 'delete', 'kick'
      antibadword: false, // Auto-delete messages with bad words
      badwords: [], // List of banned words
      badwordAction: 'delete', // 'warn', 'delete', 'kick'
      slowmode: 0, // Slowmode in seconds (0 = off)
      lock: false // Lock group settings (only admins can change name/desc/pp)
    },

    // Default SA slur + profanity seed list (case-insensitive matched)
    // Loaded into groups when antibadword is first enabled, and always available via getBadwords()
    defaultBadwords: [
      // SA township / racial slurs
      'kaffir', 'kafir', 'k*****', 'hotnot', 'hottentot', 'makwerekwere', 'mkwerekwere',
      'koelie', 'coolie', 'rooinek', 'gammat', 'gam', 'bushman', 'coloured monkey',
      'bobbejaan', 'babalaas', 'nsimbi', 'inyathi', 'pampiri', 'amakwerekwere',
      'venolia', 'boesman', 'swart gevaar', 'mateketa', 'marabunta',
      // English profanity
      'fuck', 'fucking', 'fuk', 'fck', 'shit', 'shitt', 'bitch', 'bxtch', 'biatch',
      'asshole', 'aashole', 'arsehole', 'cunt', 'c*nt', 'dick', 'cock', 'pussy',
      'bastard', 'motherfucker', 'muthafucka', 'mf', 'nigg', 'nigga', 'nigger',
      'whore', 'slut', 'hoe', 'faggot', 'fag', 'twat', 'prick', 'wanker', 'wtf',
      'stfu', 'gtfo', 'fml', 'son of a bitch', 'goddamn', 'damn', 'hell no',
      'rape', 'rapist', 'retard', 'retarded', 'idiot', 'stupid bitch',
      'dumbass', 'dumb ass', 'fuckwad', 'douchebag', 'douche bag', 'skank',
      'hooligan', 'skollie', 'bergie', 'otsotsi', 'tsotsi', 'skelm', 'boer',
      'jaap', 'rooinek', 'engelsman', 'amakipkip',
      // Extended variants to catch smart ones
      's hit', 'f uck', 'b itch', 'c unt', 'sh1t', 'fuck1', 'sht', 'fk'
    ],
    
    // API Keys (add your own)
    apiKeys: {
      fastSaver: process.env.FASTSAVER_KEY || 'fs_sk_8n3p7x0j1y2w8d6n9t8e1t3s2i3i',
      videoApi: process.env.VIDEO_API_KEY || '',
      openai: '',
      deepai: '',
      remove_bg: ''
    },
    
    // Message Configuration
    messages: {
      wait: '⏳ _Leka, loading..._',
      success: '✅ _Done, lekke!_',
      error: '❌ _Something went stukkend_',
      ownerOnly: '👑 _This one\'s for the owner only, chommie_',
      adminOnly: '🛡️ _Admins only — you need admin for this, shame_',
      groupOnly: '👥 _Group only — this needs a group, lekke_',
      privateOnly: '💬 _DM only — this one\'s private, yazi_',
      botAdminNeeded: '🤖 _Bot needs to be admin for this, moegoe_',
      invalidCommand: '❓ _No good: command hey — try .menu for the list_'
    },
    
    // Timezone
    timezone: 'Africa/Johannesburg',

    // Security team groups (JID + invite link). Used for .crew apply routing,
    // admin notification, auto-add on accept, and hired DM invite link.
    crewTeams: {
      'SSRS': {
        name: 'Royal Security',
        jid: '120363402129417473@g.us',
        invite: 'DIOeUd6Fz1vIN5CNKf8tRB',
        image: './utils/team_images/ssrs.jpeg',
        description: 'VIP Event Security — we keep the Slammed Society safe at every event, every time',
        cars: 'Golf 7, Jeep SRT',
        ranks: ['security officer', 'armed response', 'shift supervisor', 'security supervisor', 'area manager', 'operations manager', 'general manager'],
      },
      // Invites verified live 2026-10-14: Ls0Vol… = "Private Security Team"
      // group, D6LGiN… = "METRO POLICE" group. 921ab6e's swap was wrong —
      // accepting KSSPS applicants DM'd them the Metro Police invite.
      'KSSPS': {
        name: 'Private Security',
        jid: '120363409819775730@g.us',
        invite: 'Ls0VolQePSk1kSlV5scXpD',
        image: './utils/team_images/kssps.jpeg',
        description: 'Close Protection — our people stay safe, that\'s the whole job, boet',
        cars: 'Range Rover Defender',
        ranks: ['grade e', 'grade d', 'grade c', 'grade b', 'grade a'],
      },
      'KSSMP': {
        name: 'Metro Police',
        jid: '120363421626159074@g.us',
        invite: 'D6LGiNbZaSEAm4KS2kErwx',
        image: './utils/team_images/kssmp.jpeg',
        description: 'Patrol Unit — order on the streets, that\'s what we do',
        cars: 'Mercedes GLE',
        ranks: ['constable', 'senior constable', 'sergeant', 'inspector', 'chief inspector', 'superintendent', 'brigadier', 'colonel'],
      },
      'KSSMS': {
        name: 'Maganyeni Security',
        jid: '120363423238834158@g.us',
        invite: 'J5SDntb5MBt8xOC5FbUujv',
        image: './utils/team_images/kssms.jpeg',
        description: 'Management Squad — the backbone, without us nothing runs',
        cars: 'Golf 7',
        ranks: ['grade e', 'grade d', 'grade c', 'grade b', 'grade a'],
      },
      'SSGENERAL': {
        name: 'KAMI\'s Slammed Society CPM Crew',
        jid: '120363417242897528@g.us',
        invite: '',
        image: '',
        description: 'General crew — everyone\'s welcome, no gatekeeping shame',
        cars: '',
        ranks: ['member', 'senior member', 'moderator', 'admin', 'co-leader', 'leader'],
      },
    },
    
    // Limits
    maxWarnings: 3,
    
    // Social Links (optional)
    social: {
      github: 'https://github.com/AGKAMI',
      instagram: 'https://instagram.com/ag_kami',
      youtube: 'http://youtube.com/@ag_kami'
    }
};

// ── Environment overrides (panel env wins over defaults) ─────────
// Rotate sensitive values from the hosting panel without touching git:
//   OWNER_NUMBER=0833882383,0683993925  (comma separated)
//   CONTACT_NUMBER=084 082 0712
//   BOT_NAME=KAMI Bot Mini
//   BOT_PREFIX=!
if (process.env.OWNER_NUMBER) module.exports.ownerNumber = process.env.OWNER_NUMBER.split(',').map(s => s.trim()).filter(Boolean);
if (process.env.CONTACT_NUMBER) module.exports.contactNumber = process.env.CONTACT_NUMBER.trim();
if (process.env.BOT_NAME) module.exports.botName = process.env.BOT_NAME.trim();
if (process.env.BOT_PREFIX) module.exports.prefix = process.env.BOT_PREFIX.trim();
  