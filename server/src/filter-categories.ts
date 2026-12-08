// filter-categories.ts: the built-in site categories (pure data, no logic).
// Used by filtering.ts (category keys a layer can block, expanded into sites in explainLayers) and filter-routes.ts
// (shows a list's sites). The `key` of each category is stored in saved policies, so never rename a key; change
// `name` instead. The "bypass" list is the starting content of the Always blocked list (deploy/FILTER.md).
//
// Built-in starter lists for the web filter. They are deliberately short and hand-checked: well-known sites only, so
// they are a sensible start rather than a complete filter. A school adds its own lists on the Filters page (paste a
// few thousand sites from any blocklist it trusts). Each entry covers its subdomains ("youtube.com" covers
// "m.youtube.com"). Changing a list here changes it for every school on the next update, so keep entries uncontroversial.
export interface FilterCategory { key: string; name: string; description: string; sites: string[] }

export const FILTER_CATEGORIES: FilterCategory[] = [
  {
    key: "bypass",
    name: "Bypass tools",
    description: "Web proxies, VPN sites, Google Translate's website view and page-cache/archive copies: the usual ways around a filter.",
    sites: [
      // Google Translate shows any site at <site>.translate.goog, so it works as a proxy.
      "translate.goog",
      // Cached and archived copies of pages.
      "web.archive.org", "archive.ph", "archive.today", "archive.is", "archive.li", "archive.vn", "archive.md",
      "cc.bingj.com", "webcache.googleusercontent.com", "cachedview.nl", "12ft.io",
      // Web proxies.
      "croxyproxy.com", "croxyproxy.rocks", "croxyproxy.net", "proxysite.com", "kproxy.com", "hidester.com", "hide.me",
      "hidemyass.com", "blockaway.net", "proxyium.com", "4everproxy.com", "proxfree.com", "browserling.com",
      "titaniumnetwork.org",
      // VPN and anonymity services.
      "vpnbook.com", "protonvpn.com", "nordvpn.com", "expressvpn.com", "windscribe.com", "hotspotshield.com",
      "tunnelbear.com", "psiphon.ca", "torproject.org", "ultrasurf.us", "urban-vpn.com", "setupvpn.com",
    ],
  },
  {
    key: "games",
    name: "Games",
    description: "Browser game sites and game stores.",
    sites: [
      "coolmathgames.com", "poki.com", "crazygames.com", "miniclip.com", "kongregate.com", "armorgames.com", "y8.com",
      "friv.com", "kizi.com", "addictinggames.com", "roblox.com", "now.gg", "1v1.lol", "krunker.io", "slither.io",
      "agar.io", "itch.io", "silvergames.com", "gamepix.com", "lagged.com", "epicgames.com", "steampowered.com",
      "steamcommunity.com", "games.lol", "gameflare.com", "unblocked-games.s3.amazonaws.com",
    ],
  },
  {
    key: "social",
    name: "Social media and chat",
    description: "Social networks, chat apps and random-video-chat sites.",
    sites: [
      "facebook.com", "instagram.com", "tiktok.com", "snapchat.com", "x.com", "twitter.com", "reddit.com", "discord.com",
      "discord.gg", "tumblr.com", "pinterest.com", "threads.net", "bsky.app", "ome.tv", "kik.com", "whatsapp.com",
      "telegram.org", "web.telegram.org", "messenger.com", "wizz.app", "yubo.live",
    ],
  },
  {
    key: "video",
    name: "Video and streaming",
    description: "Video sites, live streams and TV services, including YouTube mirrors that dodge YouTube rules.",
    sites: [
      "youtube.com", "youtu.be", "youtube-nocookie.com", "netflix.com", "hulu.com", "disneyplus.com", "twitch.tv",
      "kick.com", "dailymotion.com", "max.com", "primevideo.com", "crunchyroll.com", "peacocktv.com", "paramountplus.com",
      "tubitv.com", "pluto.tv", "piped.video", "yewtu.be", "invidious.io",
    ],
  },
  {
    key: "music",
    name: "Music streaming",
    description: "Music and audio streaming services.",
    sites: ["spotify.com", "soundcloud.com", "pandora.com", "music.apple.com", "deezer.com", "tidal.com", "music.amazon.com"],
  },
  {
    key: "shopping",
    name: "Shopping",
    description: "Large online stores.",
    sites: ["amazon.com", "ebay.com", "walmart.com", "temu.com", "shein.com", "aliexpress.com", "etsy.com", "target.com", "wish.com"],
  },
  {
    key: "ai",
    name: "AI chatbots",
    description: "General AI chat sites. Allow them for the classes that use them with a Looser group.",
    sites: [
      "chatgpt.com", "chat.openai.com", "gemini.google.com", "claude.ai", "character.ai", "perplexity.ai", "poe.com",
      "copilot.microsoft.com", "chat.deepseek.com", "deepseek.com", "grok.com", "meta.ai", "janitorai.com",
    ],
  },
];
