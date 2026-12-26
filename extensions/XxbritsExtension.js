export default class XxbritsExtension {
  constructor(ExtensionExtra) {
    this.config = {
      name: 'XXBrits',
      color: '#d32f2fb0',
      domains_support: ['www.xxbrits.com', 'xxbrits.com'],
      domains_includes: ['/videos/', '/embed/'],
      embed_preview: 'embed',
      prefix_url: 'www.xxbrits.com',
      referer: true,
      format_support: ['mp4'],
      vtt_support: false,
      quality_support: ['1080', '720', '480', '360'],
      patterns: ['https://*.xxbrits.com/*'],
      referer_url: 'https://www.xxbrits.com/',
      version: '1.0.0'
    }
    this.extension = new ExtensionExtra(this.config)
    this.fetchcookie = this.extension.fetchcookies()

    this.qualityFields = [
      ['video_url', 'video_url_text'],
      ['video_alt_url', 'video_alt_url_text'],
      ['video_alt_url2', 'video_alt_url2_text'],
      ['video_alt_url3', 'video_alt_url3_text'],
      ['video_alt_url_hd', 'video_alt_url_hd_text']
    ]
  }

  /**
   * Full browser navigation headers, the same set that gets the plain
   * request past Cloudflare on this site.
   * @returns {Object} Request headers
   */
  browserHeaders() {
    return this.extension.getDefaultHeaders({
      Accept:
        'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      'sec-ch-ua': '"Chromium";v="130", "Google Chrome";v="130", "Not?A_Brand";v="99"',
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': '"Windows"',
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': 'none',
      'Sec-Fetch-User': '?1',
      'Upgrade-Insecure-Requests': '1'
    })
  }

  /**
   * Build the page URL to fetch from any xxbrits link: video pages keep
   * their id/slug path, embed links are fetched as-is (they carry the
   * same flashvars player config).
   * @param {string} url - Video URL
   * @returns {string|null} Page URL or null when the link is neither
   */
  buildPageUrl(url) {
    try {
      const parsed = new URL(url)
      if (/^\/embed\/\d+/i.test(parsed.pathname)) {
        return `https://${this.config.prefix_url}${parsed.pathname}`
      }
      const match = /\/videos\/(\d+\/[^/]+)\/?/i.exec(parsed.pathname)
      if (match) return `https://${this.config.prefix_url}/videos/${match[1]}/`
    } catch {}
    return null
  }

  /**
   * Read the flat `var flashvars = { ... }` object into a plain map.
   * @param {string} view - Page HTML
   * @returns {Object} Player fields
   */
  parseFlashvars(view) {
    const block = /var\s+flashvars\s*=\s*\{[\s\S]*?\};/.exec(view)
    if (!block) return {}

    const fields = {}
    const pairRegex = /([A-Za-z_]\w*)\s*:\s*'((?:[^'\\]|\\.)*)'/g
    let match

    while ((match = pairRegex.exec(block[0])) !== null) {
      fields[match[1]] = match[2].replace(/\\'/g, "'").replace(/\\"/g, '"').replace(/\\\\/g, '\\')
    }

    return fields
  }

  /**
   * Fetch a page and parse its flashvars player config.
   * @param {string} pageUrl
   * @returns {Promise<Object|null>} { status, view, $, flashvars } or null on network failure
   */
  async fetchFlashvarsPage(pageUrl) {
    const req = await this.fetchcookie(pageUrl, {
      headers: this.browserHeaders(),
      signal: AbortSignal.timeout(20000)
    }).catch(() => null)
    if (!req) return null

    const view = await req.text()
    return {
      status: req.status,
      view,
      $: this.extension.cherrio(view),
      flashvars: this.parseFlashvars(view)
    }
  }

  /**
   * On embed pages the higher quality slots hold the canonical video page
   * instead of a file; find that URL in the config (or in page links).
   * @param {string} view - Page HTML
   * @param {Object} flashvars - Player fields
   * @returns {string|null} Canonical video page URL
   */
  findCanonicalPage(view, flashvars) {
    for (const field of ['video_alt_url', 'video_alt_url2', 'video_alt_url3', 'logo_url', 'video_click_url']) {
      const value = flashvars?.[field]
      if (typeof value === 'string' && value.includes('/videos/')) return value
    }
    return /href="(https?:\/\/[^"]*\/videos\/[^"]+)"/.exec(view)?.[1] || null
  }

  async extract(url) {
    const pageUrl = this.buildPageUrl(url)

    if (!pageUrl) {
      this.extension.log('error', 'This link is not a video page', {
        code: 'NOT_A_VIDEO_PAGE',
        url
      })
      return
    }

    let page = await this.fetchFlashvarsPage(pageUrl)

    if (!page) {
      this.extension.log('error', 'Could not fetch the video page', {
        code: 'PAGE_FETCH_FAILED',
        status: 0,
        url: pageUrl
      })
      return
    }

    if (page.status === 404) {
      this.extension.log('error', 'The Video is Deleted', {
        code: 'VIDEO_DELETED',
        status: 404,
        url: pageUrl
      })
      return
    }

    // The bare embed page only exposes the default source, so follow the
    // canonical video page once when needed.
    if (page.flashvars?.embed_mode === '1') {
      const canonical = this.findCanonicalPage(page.view, page.flashvars)
      if (canonical && canonical !== pageUrl) {
        const full = await this.fetchFlashvarsPage(canonical)
        if (full?.flashvars?.video_url) page = full
      }
    }

    const { view, $ } = page
    const flashvars = page.flashvars

    if (!flashvars.video_url) {
      this.extension.log('error', 'Could not find the player on this page', {
        code: 'PLAYER_NOT_FOUND',
        status: page.status,
        url: pageUrl
      })
      return
    }

    const title =
      $('meta[property="og:title"]').attr('content') ||
      flashvars.video_title ||
      'Unknown Title'
    const thumb =
      $('meta[property="og:image"]').attr('content') || flashvars.preview_url || ''
    const durationIso = /"duration"\s*:\s*"(PT[^"]+)"/.exec(view)?.[1]
    const time_video = durationIso ? this.extension.formatDuration(durationIso, 'pt') : ''
    const videoId = flashvars.video_id || /\/embed\/(\d+)/.exec(pageUrl)?.[1] || ''

    const list_quality = []
    const seen = new Set()

    for (const [field, labelField] of this.qualityFields) {
      const fileUrl = flashvars[field]
      // Locked qualities point at the login page instead of a file
      if (!fileUrl || fileUrl.includes('?login') || !fileUrl.includes('.mp4')) continue
      if (flashvars[`${field}_redirect`] === '1') continue
      if (seen.has(fileUrl)) continue

      const quality = this.extension.normalizeQuality(
        flashvars[labelField] || /_(\d{3,4})p\.mp4/.exec(fileUrl)?.[1] || ''
      )
      if (!quality) continue

      seen.add(fileUrl)
      list_quality.push({ quality, url: fileUrl })
    }

    if (list_quality.length === 0) {
      this.extension.log('error', 'No playable source found for this video', {
        code: 'NO_SOURCE',
        status: page.status,
        url: pageUrl
      })
      return
    }

    list_quality.sort((a, b) => parseInt(b.quality) - parseInt(a.quality))

    return this.extension.createResponse({
      embed: videoId ? `https://${this.config.prefix_url}/embed/${videoId}` : '',
      video_test: list_quality[0].url,
      list_quality,
      title: title.replace(/\s*-\s*XXBRITS\s*$/i, '').trim(),
      time: time_video,
      thumb,
      status: page.status,
      force_type: 'video/mp4'
    })
  }
}
