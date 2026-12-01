import { describe, expect, it } from 'vitest'
import { sanitizeRenderedDocx } from '../DocxViewer'

describe('sanitizeRenderedDocx', () => {
  it('drops anything that could run code in the app origin', () => {
    const root = document.createElement('div')
    root.innerHTML = `
      <section class="docx">
        <p onclick="alert(1)">text</p>
        <a id="js" href="javascript:alert(1)">bad</a>
        <a id="web" href="https://example.com">web</a>
        <a id="anchor" href="#_Toc1">toc</a>
        <iframe srcdoc="<script>parent.__TAURI__</script>"></iframe>
        <img id="pic" src="blob:http://localhost/abc">
        <img id="remote" src="https://tracker.example/x.png">
        <svg><image id="svgpic" href="blob:http://localhost/def"></image></svg>
      </section>`
    sanitizeRenderedDocx(root)

    expect(root.querySelector('iframe')).toBeNull()
    expect(root.querySelector('p')!.hasAttribute('onclick')).toBe(false)
    expect(root.querySelector('#js')!.hasAttribute('href')).toBe(false)
    expect(root.querySelector('#web')!.getAttribute('href')).toBe('https://example.com')
    expect(root.querySelector('#anchor')!.getAttribute('href')).toBe('#_Toc1')
    expect(root.querySelector('#pic')!.getAttribute('src')).toMatch(/^blob:/)
    expect(root.querySelector('#remote')!.hasAttribute('src')).toBe(false)
    expect(root.querySelector('#svgpic')!.getAttribute('href')).toMatch(/^blob:/)
  })
})
