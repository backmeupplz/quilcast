import assert from 'node:assert/strict'
import { test } from 'node:test'
import { browserName, feedbackMail } from './feedback.ts'

test('the apps: subject, details after two empty lines, and nothing else', () => {
  const f = feedbackMail({ platform: 'iPhone', version: '1.2.2', build: '6', web: '0.138.0', os: 'iOS 26.1', device: 'iPhone17,1', language: 'en' })
  assert.equal(f.subject, 'Quilcast feedback (iPhone 1.2.2)')
  assert.equal(f.body, '\n\n--\nApp: Quilcast iPhone 1.2.2 (6), web 0.138.0\nSystem: iOS 26.1\nDevice: iPhone17,1\nLanguage: en\n')
  assert.equal(f.text, 'To: support@borodutch.com\nSubject: Quilcast feedback (iPhone 1.2.2)\n\nApp: Quilcast iPhone 1.2.2 (6), web 0.138.0\nSystem: iOS 26.1\nDevice: iPhone17,1\nLanguage: en\n')
  // CRLF lines, and every reserved character encoded
  assert.equal(f.url, 'mailto:support@borodutch.com?subject=Quilcast%20feedback%20%28iPhone%201.2.2%29&body=%0D%0A%0D%0A--%0D%0AApp%3A%20Quilcast%20iPhone%201.2.2%20%286%29%2C%20web%200.138.0%0D%0ASystem%3A%20iOS%2026.1%0D%0ADevice%3A%20iPhone17%2C1%0D%0ALanguage%3A%20en%0D%0A')
  const back = new URL(f.url)
  assert.equal(back.searchParams.get('subject'), f.subject)
  assert.equal(back.searchParams.get('body'), f.body.replace(/\n/g, '\r\n'))
})

test('the web: what it can tell, and no empty lines for what it can\'t', () => {
  const f = feedbackMail({ platform: 'web', version: '0.138.0', os: browserName('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'), language: 'de' })
  assert.equal(f.subject, 'Quilcast feedback (web 0.138.0)')
  assert.equal(f.body, '\n\n--\nApp: Quilcast web 0.138.0\nSystem: Chrome 131 on macOS\nLanguage: de\n')
})

test('browsers and systems', () => {
  assert.equal(browserName('Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1'), 'Safari 26 on iOS')
  assert.equal(browserName('Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0'), 'Firefox 133 on Windows')
  assert.equal(browserName('Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 EdgA/131.0.0.0'), 'Edge 131 on Android')
  assert.equal(browserName('Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1'), 'Chrome 131 on iOS')
  assert.equal(browserName('Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/27.0 Chrome/125.0.0.0 Mobile Safari/537.36'), 'Samsung Internet 27 on Android')
  assert.equal(browserName('curl/8'), '')
})
