import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { HtmlSandboxPreview, resolveSandboxPointMessage } from '../src/components/HtmlSandboxPreview';

describe('v31 HtmlSandboxPreview point-to-edit (指哪改哪)', () => {
  it('renders the Point button in the sandbox toolbar and validates strict message source + workspace file path mapping', () => {
    const markup = renderToStaticMarkup(<HtmlSandboxPreview path="src/landing.html" session="s1" version="v1" />);
    expect(markup).toContain('preview-point');

    const fakeFrameWin = {} as MessageEventSource;
    const wrongWin = {} as MessageEventSource;

    const payload = {
      favilla: 'point',
      picked: {
        page: 'about:srcdoc',
        tag: 'button',
        selector: 'button.cta',
        text: 'Launch',
        box: [24, 40, 140, 42],
        view: [1280, 800],
        style: { color: 'rgb(255, 255, 255)', background: 'rgb(20, 20, 20)' },
        html: '<button class="cta">Launch</button>',
        events: [],
      },
    };

    // Unrequested or foreign-window messages are ignored
    expect(resolveSandboxPointMessage({ source: fakeFrameWin, data: payload }, fakeFrameWin, false, 'src/landing.html')).toEqual({
      handled: false,
      pointed: null,
    });
    expect(resolveSandboxPointMessage({ source: wrongWin, data: payload }, fakeFrameWin, true, 'src/landing.html')).toEqual({
      handled: false,
      pointed: null,
    });

    // Authentic reply from sandboxed srcDoc maps page="about:srcdoc" -> workspace path "src/landing.html"
    const res = resolveSandboxPointMessage({ source: fakeFrameWin, data: payload }, fakeFrameWin, true, 'src/landing.html');
    expect(res.handled).toBe(true);
    expect(res.pointed?.page).toBe('src/landing.html');
    expect(res.pointed?.selector).toBe('button.cta');
    expect(res.pointed?.text).toBe('Launch');
  });
});
