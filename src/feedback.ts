// *Send feedback…*: an email to support with the app and system filled in, the same everywhere Plaintext's is
// (board #1703). Only what the app and the system are goes in, never who's signed in (no fid, name or keys).
export const SUPPORT = 'support@borodutch.com'

/** What the iOS and Android apps tell the page about themselves (App.swift `device`, MainActivity.java `device()`). */
export type Native = { platform: string; version: string; build: string; os: string; device: string }

/** The email: `platform` is "web", or the app's (iPhone, iPad, Android) with its own version and build; `web` is the
 *  page's version, which the apps show too. */
export function feedbackMail(o: { platform: string; version: string; build?: string; web?: string; os?: string; device?: string; language?: string }) {
  const subject = `Quilcast feedback (${o.platform} ${o.version})`
  const app = `Quilcast ${o.platform} ${o.version}${o.build ? ` (${o.build})` : ''}${o.web ? `, web ${o.web}` : ''}`
  const details = ([['App', app], ['System', o.os], ['Device', o.device], ['Language', o.language]] as const)
    .filter(([, x]) => x)
    .map(([k, x]) => `${k}: ${x}\n`)
    .join('')
  const body = `\n\n--\n${details}`
  // encodeURIComponent leaves !'()* alone, which some mail apps read as their own
  const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  const url = `mailto:${SUPPORT}?subject=${enc(subject)}&body=${enc(body.replace(/\n/g, '\r\n'))}`
  return { subject, body, url, text: `To: ${SUPPORT}\nSubject: ${subject}\n\n${details}` }
}

/** This browser and system as the email names them, e.g. "Chrome 131 on macOS". */
export function browserName(ua: string) {
  const b = ([['Edge', /Edg(?:A|iOS)?\/(\d+)/], ['Opera', /OPR\/(\d+)/], ['Samsung Internet', /SamsungBrowser\/(\d+)/], ['Firefox', /(?:Firefox|FxiOS)\/(\d+)/], ['Chrome', /(?:Chrome|CriOS)\/(\d+)/], ['Safari', /Version\/(\d+)[.\d]* .*Safari/]] as const)
    .map(([n, r]) => [n, ua.match(r)] as const)
    .find(([, m]) => m)
  const os = ([['Android', /Android/], ['iOS', /iPhone|iPad/], ['ChromeOS', /CrOS/], ['macOS', /Mac OS X/], ['Windows', /Windows/], ['Linux', /Linux/]] as const).find(([, r]) => r.test(ua))
  return [b && `${b[0]} ${b[1]![1]}`, os?.[0]].filter(Boolean).join(' on ')
}
