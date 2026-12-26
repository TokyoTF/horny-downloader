export default class PimpbunnyExtension {
  constructor(ExtensionExtra) {
    this.config = {
      name: 'Pimpbunny',
      color: '#FF69b4b0',
      domains_support: ['pimpbunny.com'],
      domains_includes: ['/videos/', '/embed/'],
      embed_preview: 'embed',
      prefix_url: 'pimpbunny.com',
      referer: true,
      format_support: ['mp4'],
      vtt_support: false,
      quality_support: ['1440', '1080', '720', '480', '360'],
      patterns: ['https://*.pimpbunny.com/*'],
      referer_url: 'https://pimpbunny.com/',
      version: '1.4.0'
    }
    this.extension = new ExtensionExtra(this.config)
    this.fetchcookie = this.extension.fetchcookies()

    this.originHosts = ['upload.pimpbunny.com', 'upload-bypass.pimpbunny.com']
  }

  /**
   * Full browser navigation headers. Bunny Shield decides whether to show its
   * challenge from the shape of the request, and a bare User-Agent/Referer
   * pair (the defaults) is challenged almost every time, while a complete
   * Chrome navigation header set is let through to the real page.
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
   * Fetch the video page. The main domain is tried first with browser
   * navigation headers (retried, since the shield lets similar requests
   * through only intermittently); when it still answers with its
   * "Establishing a secure connection" challenge the same path is retried on
   * the origin hosts, and finally through a real browser window, which runs
   * the shield's own proof-of-work script.
   * @param {string} videoId - Video slug taken from the URL
   * @returns {Promise<{status:number, view:string}|null>} Page payload, or null when every host failed
   */
  async fetchVideoPage(videoId) {
    // The real page also references bunny-shield assets, so only the challenge
    // title / PoW marker reliably mean we were blocked.
    const shielded = (view) =>
      view.includes('data-pow=') || view.includes('Establishing a secure connection')
    const path = `/videos/${videoId}`
    const pageUrl = `https://${this.config.prefix_url}${path}`

    // Two tries are enough: the shield decision is deterministic for a given
    // IP + header set, so hammering it only adds rate-limit pressure.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const req = await this.fetchcookie(pageUrl, {
          headers: this.browserHeaders(),
          signal: AbortSignal.timeout(15000)
        })
        const view = await req.text()
        if (req.ok && !shielded(view)) return { status: req.status, view }
      } catch {}
    }

    for (const host of this.originHosts) {
      try {
        const req = await this.fetchcookie(`http://${host}${path}`, {
          headers: this.extension.getDefaultHeaders({ Host: this.config.prefix_url }),
          signal: AbortSignal.timeout(8000)
        })
        const view = await req.text()
        if (req.ok && !shielded(view)) return { status: req.status, view }
      } catch {}
    }

    try {
      const browserResp = await this.extension.cloudflareFetch(pageUrl)
      const view = await browserResp.text()
      if (!shielded(view)) return { status: 200, view }
    } catch {}

    this.extension.log('error', 'Could not fetch the video page from pimpbunny or its origin hosts', {
      code: 'PAGE_FETCH_FAILED',
      status: 403,
      url: pageUrl
    })
    return null
  }

  /**
   * Parse the current Astro player island. The OpenPlayer component receives
   * its data through the island `props` attribute, serialized with every value
   * wrapped as [type, value]: videoId, initialSource (the default quality
   * file) and sources (one entry per quality, empty src when unavailable).
   * @param {Object} $ - Cheerio instance
   * @returns {Object|null} { videoId, list_quality } or null when absent
   */
  parseAstroPlayer($) {
    const rawProps = $('astro-island[component-url*="OpenPlayer"]').first().attr('props')
    if (!rawProps) return null

    try {
      const props = JSON.parse(
        rawProps.replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&#39;/g, "'")
      )
      const unwrap = (value) => (Array.isArray(value) ? value[1] : value)

      const list_quality = []
      for (const entry of unwrap(props.sources) || []) {
        const item = Array.isArray(entry) ? unwrap(entry) : entry
        const src = unwrap(item?.src)
        const label = unwrap(item?.name) || unwrap(item?.quality) || ''
        const quality = this.extension.normalizeQuality(label)
        if (src && quality) list_quality.push({ quality, url: src })
      }

      const initialSource = unwrap(props.initialSource)
      if (initialSource && !list_quality.some((q) => q.url === initialSource)) {
        const quality = this.extension.normalizeQuality(/_(\d{3,4})p\.mp4/.exec(initialSource)?.[1] || '')
        if (quality) list_quality.push({ quality, url: initialSource })
      }

      if (list_quality.length === 0) return null
      return { videoId: String(unwrap(props.videoId) || ''), list_quality }
    } catch {
      return null
    }
  }

  /**
   * Resolve a token media URL to its final storage URL by following the
   * redirect with browser navigation headers. Returns the original URL when
   * no redirect happened (e.g. the shield challenged this request too).
   * @param {string} mediaUrl - Token media URL from the player config
   * @returns {Promise<string>} Final storage URL, or the original one
   */
  async resolveMediaUrl(mediaUrl) {
    try {
      const req = await this.fetchcookie(mediaUrl, {
        headers: {
          ...this.browserHeaders(),
          'Sec-Fetch-Dest': 'video',
          'Sec-Fetch-Mode': 'no-cors',
          'Sec-Fetch-Site': 'same-origin',
          Range: 'bytes=0-0'
        },
        signal: AbortSignal.timeout(15000)
      })
      await req.arrayBuffer().catch(() => {})
      if ((req.status === 200 || req.status === 206) && req.url && req.url !== mediaUrl) {
        return req.url
      }
    } catch {}
    return mediaUrl
  }

  async extract(url) {
    const videoId = this.extension.extractVideoId(url)

    const page = await this.fetchVideoPage(videoId)
    if (!page) return

    const view = page.view
    const $ = this.extension.cherrio(view)

    const title_video = ($('meta[property="og:title"]').attr('content') || '').replace(
      /\s*\|\s*PimpBunny\s*$/i,
      ''
    )
    const thumb_video = $('meta[property="og:image"]').attr('content') || ''
    let videoId_num = thumb_video.split('/')[6] || ''

    const scriptMatch = view.match(
      /var\s+t[0-9a-f]+\s*=\s*\{[\s\S]*?\bvideo_id\b[\s\S]*?\bvideo_url\b[\s\S]*?\};/
    )

    let list_quality = []

    if (scriptMatch) {
      let objStr = scriptMatch[0].replace(/^var\s+t[0-9a-f]+\s*=\s*/, '').replace(/;\s*$/, '')
      objStr = objStr.replace(/([{,]\s*)(\w+):/g, '$1"$2":').replace(/'/g, '"')
      const playerConfig = JSON.parse(objStr)

      const license_code = playerConfig.license_code || ''

      const qualityFields = [
        { field: 'video_url', text: 'video_url_text' },
        { field: 'video_alt_url', text: 'video_alt_url_text' },
        { field: 'video_alt_url2', text: 'video_alt_url2_text' },
        { field: 'video_alt_url3', text: 'video_alt_url3_text' },
        { field: 'video_alt_url_hd', text: 'video_alt_url_hd_text' }
      ]

      for (const q of qualityFields) {
        const videoUrl = playerConfig[q.field]
        const qualityText = playerConfig[q.text] || ''

        if (videoUrl && typeof videoUrl === 'string') {
          let decodedUrl
          if (videoUrl.startsWith('function/')) {
            decodedUrl = this.kvsDecode(videoUrl, license_code)
          } else {
            decodedUrl = videoUrl
          }

          const quality = qualityText.replace('p', '')
          if (quality && decodedUrl) {
            list_quality.push({ quality, url: decodedUrl })
          }
        }
      }
    } else {
      // Current Astro template: the player data rides in the island props
      const astro = this.parseAstroPlayer($)
      if (!astro) {
        this.extension.log('error', 'Could not find the player on this page', {
          code: 'PLAYER_NOT_FOUND',
          status: page.status,
          url
        })
        return
      }

      list_quality = astro.list_quality
      if (astro.videoId) videoId_num = astro.videoId
    }

    list_quality.sort((a, b) => parseInt(b.quality) - parseInt(a.quality))

    // The token URLs (get_video / get_file) sit behind Bunny Shield: the app
    // downloads with a bare ffmpeg User-Agent and gets the challenge page.
    // Resolve each one to its final storage URL (full browser headers pass
    // the shield and follow the redirect); storage hosts then serve the file
    // to any client, so the normal download path works untouched.
    await Promise.all(
      list_quality.map(async (entry) => {
        entry.url = await this.resolveMediaUrl(entry.url)
      })
    )

    const video_test = list_quality.length > 0 ? list_quality[0].url : ''

    const durationMeta = $('meta[property="video:duration"]').attr('content')
    let time_video = ''
    if (durationMeta) {
      time_video = this.extension.formatDuration(parseInt(durationMeta))
    }

    return this.extension.createResponse({
      embed: `https://${this.config.prefix_url}/embed/${videoId_num}`,
      video_test,
      list_quality,
      title: title_video,
      time: time_video,
      thumb: thumb_video,
      status: page.status,
      force_type: 'video/mp4'
    })
  }

  calcseed(lc, hr = '16') {
    const f = lc.replace(/\$/g, '').replace(/0/g, '1')
    const j = Math.floor(f.length / 2)
    const k = parseInt(f.slice(0, j + 1))
    const el = parseInt(f.slice(j))
    const fi = Math.abs(el - k) * 4
    const s = fi.toString()
    const i = Math.floor(parseInt(hr) / 2) + 2
    let m = ''

    for (let g2 = 0; g2 <= j; g2++) {
      for (let h = 1; h < 5; h++) {
        let n = parseInt(lc[g2 + h]) + parseInt(s[g2])
        if (n >= i) {
          n -= i
        }
        m += n.toString()
      }
    }
    return m
  }

  kvsDecode(vu, lc, hr = '16') {
    if (!vu.startsWith('function/')) {
      return vu
    }

    const vup = vu.split('/')
    const uhash = vup[7].slice(0, 2 * parseInt(hr))
    const nchash = vup[7].slice(2 * parseInt(hr))
    const seed = this.calcseed(lc, hr)

    if (seed && uhash) {
      let uhashArr = uhash.split('')
      for (let k = uhashArr.length - 1; k >= 0; k--) {
        let el = k
        for (let m = k; m < seed.length; m++) {
          el += parseInt(seed[m])
        }
        while (el >= uhashArr.length) {
          el -= uhashArr.length
        }

        const newUhash = []
        for (let o = 0; o < uhashArr.length; o++) {
          if (o === k) {
            newUhash.push(uhashArr[el])
          } else if (o === el) {
            newUhash.push(uhashArr[k])
          } else {
            newUhash.push(uhashArr[o])
          }
        }
        uhashArr = newUhash
      }
      vup[7] = uhashArr.join('') + nchash
    }

    const timestamp = Date.now()
    return vup.slice(2).join('/') + '&rnd=' + timestamp
  }
}
