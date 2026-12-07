// STT 客户端测试（全 mock fetch）：multipart 构造 / verbose_json 解析 / 错误类型 / 静音 WAV。
import { describe, expect, it } from 'vitest';
import {
  buildSilentWav,
  isSttConfig,
  MAX_STT_FILE_BYTES,
  SttError,
  transcribeAudio,
  type TranscribeParams,
} from '../lib/transcribe';

const BASE = {
  baseURL: 'https://api.groq.com/openai/v1/', // 末尾斜杠应被归一
  apiKey: 'gsk_test',
  model: 'whisper-large-v3',
};

function params(fetchImpl: typeof fetch, bytes?: ArrayBuffer): TranscribeParams {
  return {
    ...BASE,
    bytes: bytes ?? new Uint8Array([1, 2, 3]).buffer,
    filename: 'audio.m4a',
    mimeType: 'audio/mp4',
    fetchImpl,
  };
}

function capture(handler: () => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: unknown, init?: RequestInit) => {
    calls.push({ url: String(url), init: init! });
    return handler();
  }) as typeof fetch;
  return { calls, fetchImpl };
}

describe('transcribeAudio 请求构造', () => {
  it('multipart 含 file/model/response_format/timestamp_granularities；Bearer 头正确；无手动 Content-Type', async () => {
    const { calls, fetchImpl } = capture(
      () =>
        new Response(
          JSON.stringify({ text: '你好', segments: [{ start: 0, end: 1.5, text: '你好' }] }),
          { status: 200 },
        ),
    );
    const r = await transcribeAudio(params(fetchImpl));
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.groq.com/openai/v1/audio/transcriptions');
    expect(calls[0].init.method).toBe('POST');
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer gsk_test');
    expect(headers['Content-Type']).toBeUndefined(); // boundary 由运行时生成
    const form = calls[0].init.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect(form.get('model')).toBe('whisper-large-v3');
    expect(form.get('response_format')).toBe('verbose_json');
    expect(form.get('timestamp_granularities[]')).toBe('segment');
    const file = form.get('file') as File;
    expect(file.name).toBe('audio.m4a');
    expect(file.size).toBe(3);
    expect(file.type).toBe('audio/mp4');
    expect(r.cues).toEqual([{ start: 0, end: 1.5, text: '你好' }]);
    expect(r.text).toBe('你好');
  });
});

describe('transcribeAudio 响应解析', () => {
  it('segments → cues：数字转换、trim、丢空文本与非法时间', async () => {
    const { fetchImpl } = capture(
      () =>
        new Response(
          JSON.stringify({
            segments: [
              { start: '0.5', end: 2, text: '  第一句  ' },
              { start: 2, end: 3, text: '   ' },
              { start: 'x', end: 4, text: '坏时间' },
            ],
          }),
          { status: 200 },
        ),
    );
    const r = await transcribeAudio(params(fetchImpl));
    expect(r.cues).toEqual([{ start: 0.5, end: 2, text: '第一句' }]);
    expect(r.text).toBe('');
  });

  it('无 segments 但有 text → cues 空、text 保留（调用方决定降级）', async () => {
    const { fetchImpl } = capture(
      () => new Response(JSON.stringify({ text: '整段文本' }), { status: 200 }),
    );
    const r = await transcribeAudio(params(fetchImpl));
    expect(r.cues).toEqual([]);
    expect(r.text).toBe('整段文本');
  });

  it('非 JSON 响应 → bad_response', async () => {
    const { fetchImpl } = capture(() => new Response('<html>bad gateway</html>', { status: 200 }));
    const err = await transcribeAudio(params(fetchImpl)).catch((e) => e);
    expect(err).toBeInstanceOf(SttError);
    expect((err as SttError).kind).toBe('bad_response');
  });
});

describe('transcribeAudio 错误类型', () => {
  it('超过 25MB → file_too_large，且在发请求前拒绝', async () => {
    let called = 0;
    const fetchImpl = (async () => {
      called++;
      return new Response('{}');
    }) as typeof fetch;
    const big = new ArrayBuffer(MAX_STT_FILE_BYTES + 1);
    const err = await transcribeAudio(params(fetchImpl, big)).catch((e) => e);
    expect(called).toBe(0);
    expect(err).toBeInstanceOf(SttError);
    expect((err as SttError).kind).toBe('file_too_large');
    expect((err as SttError).userMessage).toContain('25MB');
  });

  it('401→auth / 429→quota / 408→timeout / 413→file_too_large，userMessage 为中文可操作提示', async () => {
    const cases = [
      [401, 'auth'],
      [429, 'quota'],
      [408, 'timeout'],
      [413, 'file_too_large'],
    ] as const;
    for (const [status, kind] of cases) {
      const { fetchImpl } = capture(() => new Response('nope', { status }));
      const err = await transcribeAudio(params(fetchImpl)).catch((e) => e);
      expect(err).toBeInstanceOf(SttError);
      expect((err as SttError).kind).toBe(kind);
      expect((err as SttError).userMessage.length).toBeGreaterThan(0);
    }
  });

  it('网络异常 → network；AbortError → aborted（userMessage=已取消）', async () => {
    const netImpl = (async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;
    const e1 = await transcribeAudio(params(netImpl)).catch((e) => e);
    expect((e1 as SttError).kind).toBe('network');

    const abImpl = (async () => {
      throw new DOMException('The operation was aborted.', 'AbortError');
    }) as typeof fetch;
    const e2 = await transcribeAudio(params(abImpl)).catch((e) => e);
    expect((e2 as SttError).kind).toBe('aborted');
    expect((e2 as SttError).userMessage).toBe('已取消');
  });
});

describe('buildSilentWav', () => {
  it('RIFF 头：尺寸 / mono / 16kHz / 16bit，数据区全 0', () => {
    const buf = buildSilentWav(1);
    const v = new DataView(buf);
    const ascii = (off: number, len: number) =>
      String.fromCharCode(...new Uint8Array(buf, off, len));
    expect(buf.byteLength).toBe(44 + 16000 * 2);
    expect(ascii(0, 4)).toBe('RIFF');
    expect(v.getUint32(4, true)).toBe(36 + 16000 * 2);
    expect(ascii(8, 4)).toBe('WAVE');
    expect(v.getUint16(20, true)).toBe(1); // PCM
    expect(v.getUint16(22, true)).toBe(1); // channels = 1
    expect(v.getUint32(24, true)).toBe(16000); // sample rate
    expect(v.getUint32(28, true)).toBe(32000); // byte rate
    expect(v.getUint16(34, true)).toBe(16); // bits per sample
    expect(ascii(36, 4)).toBe('data');
    expect(v.getUint32(40, true)).toBe(16000 * 2);
    expect(new Uint8Array(buf, 44).every((b) => b === 0)).toBe(true);
  });

  it('seconds=2 → 数据区翻倍', () => {
    expect(buildSilentWav(2).byteLength).toBe(44 + 16000 * 2 * 2);
  });
});

describe('isSttConfig', () => {
  it('baseURL / apiKey / model 三项齐全才算已配置', () => {
    expect(isSttConfig('https://x', 'k', 'm')).toBe(true);
    expect(isSttConfig('', 'k', 'm')).toBe(false);
    expect(isSttConfig('https://x', '   ', 'm')).toBe(false);
    expect(isSttConfig('https://x', 'k', '')).toBe(false);
    expect(isSttConfig()).toBe(false);
  });
});

describe('transcribeAudio 阿里云百炼', () => {
  const TEST_KEY = 'not-a-real-key';
  const aliyun = {
    provider: 'aliyun' as const,
    baseURL: 'https://dashscope.aliyuncs.com/api/v1',
    apiKey: TEST_KEY,
    model: 'qwen-audio-3.1-asr-flash',
    mimeType: 'audio/mp4',
    filename: 'audio.m4a',
  };

  function aliyunParams(fetchImpl: typeof fetch, extra: Partial<TranscribeParams> = {}): TranscribeParams {
    return {
      ...aliyun,
      bytes: new Uint8Array([1, 2, 3]).buffer,
      fetchImpl,
      ...extra,
    };
  }

  it('按 DashScope 同步协议发送 Base64 data URI，并解析 SSE 中的全部句子时间戳', async () => {
    const sse = [
      'data:{"output":{"text":"第一句","sentence":{"sentence_id":1,"begin_time":0,"end_time":1200,"text":"第一句","sentence_end":true}}}',
      'data:{"output":{"text":"第一句第二句","sentence":{"sentence_id":2,"begin_time":1200,"end_time":2600,"text":"第二句","sentence_end":true}}}',
    ].join('\n\n');
    const { calls, fetchImpl } = capture(
      () =>
        new Response(sse, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        }),
    );

    const r = await transcribeAudio(aliyunParams(fetchImpl));
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(
      'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation',
    );
    expect(calls[0].init.method).toBe('POST');
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${TEST_KEY}`);
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers['X-DashScope-SSE']).toBe('enable');

    const body = JSON.parse(String(calls[0].init.body));
    expect(body.model).toBe('qwen-audio-3.1-asr-flash');
    expect(body.parameters.format).toBe('m4a');
    expect(body.input.messages[0].content[0].type).toBe('input_audio');
    expect(body.input.messages[0].content[0].input_audio.data).toBe(
      'data:audio/mp4;base64,AQID',
    );

    expect(r.cues).toEqual([
      { start: 0, end: 1.2, text: '第一句' },
      { start: 1.2, end: 2.6, text: '第二句' },
    ]);
    expect(r.text).toBe('第一句第二句');
  });

  it('qwen3-asr-flash 使用 audio 字段 + asr_options，并解析 choices.message.content', async () => {
    const { calls, fetchImpl } = capture(
      () =>
        new Response(
          JSON.stringify({
            output: {
              choices: [
                {
                  finish_reason: 'stop',
                  message: { role: 'assistant', content: [{ text: '你好' }, { text: '世界' }] },
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );

    const r = await transcribeAudio(
      aliyunParams(fetchImpl, { model: 'qwen3-asr-flash' }),
    );
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.input.messages[0].content[0]).toEqual({
      audio: 'data:audio/mp4;base64,AQID',
    });
    expect(body.parameters).toEqual({ asr_options: { enable_itn: false } });
    expect(body.parameters.format).toBeUndefined();
    expect(r.cues).toEqual([]);
    expect(r.text).toBe('你好世界');
  });

  it('qwen3-asr-flash 的 message.content 多帧增量与累计文本都不会截断或重复', async () => {
    const cases = [
      {
        name: '逐帧增量',
        frames: ['欢迎', '使用', '。'],
        expected: '欢迎使用。',
      },
      {
        name: '累计帧 + 最终完整帧',
        frames: ['欢迎', '欢迎使用', '欢迎使用。'],
        expected: '欢迎使用。',
      },
    ];
    for (const item of cases) {
      const sse = item.frames
        .map(
          (text) =>
            `data:${JSON.stringify({
              output: { choices: [{ message: { content: [{ text }] } }] },
            })}`,
        )
        .join('\n\n');
      const { fetchImpl } = capture(
        () =>
          new Response(sse, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          }),
      );
      const r = await transcribeAudio(
        aliyunParams(fetchImpl, { model: 'qwen3-asr-flash' }),
      );
      expect(r.text, item.name).toBe(item.expected);
    }
  });

  it('qwen3-asr-flash 的 SSE delta.content 能拼接为整段文本', async () => {
    const sse = [
      'data:{"output":{"choices":[{"delta":{"content":"欢迎"}}]}}',
      'data:{"output":{"choices":[{"delta":{"content":"使用"}}]}}',
      'data:{"output":{"choices":[{"delta":{"content":"。"},"finish_reason":"stop"}]}}',
    ].join('\n\n');
    const { fetchImpl } = capture(
      () =>
        new Response(sse, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
    );

    const r = await transcribeAudio(
      aliyunParams(fetchImpl, { model: 'qwen3-asr-flash' }),
    );
    expect(r.cues).toEqual([]);
    expect(r.text).toBe('欢迎使用。');
  });

  it('普通 JSON 响应的 output.sentences 也归一化为 cues', async () => {
    const { fetchImpl } = capture(
      () =>
        new Response(
          JSON.stringify({
            output: {
              text: '整段文本',
              sentences: [
                { sentence_id: 1, begin_time: 100, end_time: 900, text: '第一句' },
                { sentence_id: 2, begin_time: 900, end_time: 1600, text: '第二句' },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    const r = await transcribeAudio(aliyunParams(fetchImpl));
    expect(r.cues).toEqual([
      { start: 0.1, end: 0.9, text: '第一句' },
      { start: 0.9, end: 1.6, text: '第二句' },
    ]);
    expect(r.text).toBe('整段文本');
  });

  it('超过 5 分钟在发请求前拒绝；qwen3-asr-flash 的 10MB 上限同样前置校验', async () => {
    let called = 0;
    const fetchImpl = (async () => {
      called++;
      return new Response('{}');
    }) as typeof fetch;

    const long = await transcribeAudio(
      aliyunParams(fetchImpl, { durationSec: 301 }),
    ).catch((e) => e);
    expect(called).toBe(0);
    expect((long as SttError).kind).toBe('audio_too_long');
    expect((long as SttError).userMessage).toContain('5 分钟');

    const big = await transcribeAudio(
      aliyunParams(fetchImpl, {
        model: 'qwen3-asr-flash',
        bytes: new ArrayBuffer(10 * 1024 * 1024 + 1),
      }),
    ).catch((e) => e);
    expect(called).toBe(0);
    expect((big as SttError).kind).toBe('file_too_large');
    expect((big as SttError).userMessage).toContain('10MB');
  });

  it('DashScope 错误体按 HTTP 状态映射为领域错误', async () => {
    const { fetchImpl } = capture(
      () =>
        new Response(JSON.stringify({ code: 'InvalidApiKey', message: 'bad key' }), {
          status: 401,
        }),
    );
    const err = await transcribeAudio(aliyunParams(fetchImpl)).catch((e) => e);
    expect(err).toBeInstanceOf(SttError);
    expect((err as SttError).kind).toBe('auth');
    expect((err as SttError).status).toBe(401);
  });

  it('HTTP 200 + {code,message} 业务错误保留真实原因，不误报为非法 JSON', async () => {
    const { fetchImpl } = capture(
      () =>
        new Response(JSON.stringify({ code: 'InvalidApiKey', message: 'bad key' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const err = await transcribeAudio(aliyunParams(fetchImpl)).catch((e) => e);
    expect(err).toBeInstanceOf(SttError);
    expect((err as SttError).kind).toBe('bad_response');
    expect((err as SttError).message).toContain('InvalidApiKey');
  });
});
