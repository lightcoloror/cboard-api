'use strict';

const chai = require('chai');
const sharp = require('sharp');
const {
  DEFAULT_IMAGE_TIMEOUT_MS,
  buildAacPictogramPrompt,
  buildReferenceEditPrompt,
  createCommunicationPictogramGenerationProvider,
  normalizeGenerationLabel,
  runWithAbortableTimeout
} = require('../../api/helpers/communicationPictogramGenerationProvider');

const expect = chai.expect;

async function createPng() {
  return sharp({
    create: {
      width: 32,
      height: 32,
      channels: 4,
      background: { r: 20, g: 160, b: 80, alpha: 1 }
    }
  })
    .png()
    .toBuffer();
}

describe('Communication pictogram generation provider', function() {
  it('reuses the configured AI client and returns a bounded private PNG', async function() {
    const requests = [];
    const png = await createPng();
    const provider = createCommunicationPictogramGenerationProvider({
      env: {
        AI_IMAGE_MODEL: 'gpt-image-1',
        AI_IMAGE_REQUEST_TIMEOUT_MS: '90000'
      },
      aiProvider: {
        provider: 'openai-compatible',
        baseUrl: 'https://images.example/v1',
        client: {
          images: {
            generate: async (body, options) => {
              requests.push({ body, options });
              return {
                data: [{ b64_json: png.toString('base64') }],
                usage: {
                  input_tokens: 12,
                  output_tokens: 20,
                  total_tokens: 32
                }
              };
            }
          }
        }
      }
    });

    const result = await provider.generate(
      { label: '豆浆', libraryStatus: 'missing' },
      { userId: 'private-user-id' }
    );
    const normalized = await sharp(
      Buffer.from(result.imageBase64, 'base64')
    ).metadata();

    expect(result).to.include({
      mimeType: 'image/png',
      provider: 'openai-compatible',
      model: 'gpt-image-1',
      useScope: 'device-private',
      sourceStored: false,
      publicLicenseDeclared: false,
      providerTermsApply: true
    });
    expect(result.generationId).to.be.a('string').and.not.equal('');
    expect(result.usage.total_tokens).to.equal(32);
    expect(normalized).to.include({ format: 'png', width: 300, height: 300 });
    expect(requests[0].body).to.include({
      model: 'gpt-image-1',
      background: 'opaque',
      output_format: 'png',
      quality: 'low',
      size: '1024x1024'
    });
    expect(requests[0].body.user).to.match(/^[a-f0-9]{64}$/);
    expect(requests[0].body.user).not.to.equal('private-user-id');
    expect(requests[0].options.timeout).to.equal(90000);
    expect(requests[0].body.prompt).to.include('豆浆');
    expect(requests[0].body.prompt).to.include('no written words');
  });

  it('requires an explicit image model and rejects malformed provider output', async function() {
    expect(
      createCommunicationPictogramGenerationProvider({
        env: {},
        aiProvider: { client: { images: { generate() {} } } }
      })
    ).to.equal(null);
    expect(normalizeGenerationLabel('  水\n\u0000杯  ')).to.equal('水 杯');
    expect(buildAacPictogramPrompt('水')).not.to.include('watermark allowed');

    const provider = createCommunicationPictogramGenerationProvider({
      env: { AI_IMAGE_MODEL: 'dall-e-3' },
      aiProvider: {
        provider: 'openai-compatible',
        baseUrl: 'https://images.example/v1',
        client: {
          images: { generate: async () => ({ data: [{ url: 'https://x' }] }) }
        }
      }
    });
    let error;
    try {
      await provider.generate({ label: '水', libraryStatus: 'missing' });
    } catch (caught) {
      error = caught;
    }
    expect(error).to.have.property('status', 502);
  });

  it('builds safe static and 2-panel sprite reference-edit prompts without embedded text rules', function() {
    const staticPrompt = buildReferenceEditPrompt({
      label: '血糖试纸',
      regenHint: 'finger blood drop onto test strip'
    });
    expect(staticPrompt).to.include('#231F20');
    expect(staticPrompt).to.include('zero written words');
    expect(staticPrompt).to.include('血糖试纸');

    const spritePrompt = buildReferenceEditPrompt({
      label: '打伞',
      isAnimatedAction: true
    });
    expect(spritePrompt).to.include('2-panel horizontal split');
    expect(spritePrompt).to.include('#FFFFFF');
    expect(spritePrompt).to.include('zero written words');
  });

  it('uploads PNG reference via toFile for editFromReference and blocks personal photos with 403', async function() {
    const editCalls = [];
    const png = await createPng();
    const spriteRaw = await require('sharp')({
      create: {
        width: 64,
        height: 32,
        channels: 4,
        background: { r: 255, g: 255, b: 255, alpha: 1 }
      }
    })
      .png()
      .toBuffer();

    const provider = createCommunicationPictogramGenerationProvider({
      env: { AI_IMAGE_MODEL: 'gpt-image-1' },
      aiProvider: {
        provider: 'openai-compatible',
        baseUrl: 'https://images.example/v1',
        client: {
          images: {
            generate: async () => ({ data: [{ b64_json: png.toString('base64') }] }),
            edit: async (body, options) => {
              editCalls.push({ body, options });
              return {
                data: [{
                  b64_json: (body.size === '1536x1024' ? spriteRaw : png).toString('base64')
                }],
                usage: { total_tokens: 18 }
              };
            }
          }
        }
      }
    });

    // Privacy check before touching client.images.edit
    let privacyErr;
    try {
      await provider.editFromReference({
        label: '妈妈',
        referencePngBuffer: png,
        containsPersonalPhoto: true
      });
    } catch (caught) {
      privacyErr = caught;
    }
    expect(privacyErr).to.include({ status: 403, code: 'PRIVACY_PERSONAL_PHOTO_BLOCKED' });
    expect(editCalls).to.have.lengthOf(0);

    // Static reference refinement
    const staticOut = await provider.editFromReference(
      { label: '血糖试纸', referencePngBuffer: png, isAnimatedAction: false },
      { userId: 'family-1' }
    );
    expect(staticOut.mimeType).to.equal('image/png');
    expect(staticOut.isAnimatedAction).to.equal(false);
    expect(staticOut.rawImageBuffer).to.be.instanceOf(Buffer);
    expect(editCalls).to.have.lengthOf(1);
    expect(editCalls[0].body.size).to.equal('1024x1024');
    expect(editCalls[0].body.image).to.exist;

    // 2-panel sprite mode skips square 300x300 squashing so caller can slice panels cleanly
    const spriteOut = await provider.editFromReference({
      label: '眼镜盒',
      referencePngBuffer: png,
      isAnimatedAction: true
    });
    expect(spriteOut.isAnimatedAction).to.equal(true);
    expect(Buffer.compare(spriteOut.rawImageBuffer, spriteRaw)).to.equal(0);
    expect(editCalls[1].body.size).to.equal('1536x1024');
  });

  it('defaults timeout to 30000ms and aborts cleanly on timeout or caller cancellation', async function() {
    expect(DEFAULT_IMAGE_TIMEOUT_MS).to.equal(30000);
    const provider = createCommunicationPictogramGenerationProvider({
      env: { AI_IMAGE_MODEL: 'gpt-image-1' },
      aiProvider: {
        provider: 'openai-compatible',
        baseUrl: 'https://images.example/v1',
        client: {
          images: {
            generate: async (_body, options) => {
              expect(options.timeout).to.equal(30000);
              expect(options.signal).to.exist;
              return new Promise((_resolve, reject) => {
                options.signal.addEventListener('abort', () => {
                  const err = new Error('aborted');
                  err.name = 'AbortError';
                  reject(err);
                }, { once: true });
              });
            },
            edit: async (_body, options) => {
              expect(options.timeout).to.equal(30000);
              const err = new Error('Request timed out.');
              err.name = 'APIConnectionTimeoutError';
              throw err;
            }
          }
        }
      }
    });
    expect(provider.timeoutMs).to.equal(30000);

    // Caller abort cancels in-flight generate request with 499 AI_REQUEST_ABORTED
    const ac = new AbortController();
    const pending = provider.generate(
      { label: '水', libraryStatus: 'missing' },
      { userId: 'u1', signal: ac.signal }
    );
    setImmediate(() => ac.abort());
    let cancelErr;
    try {
      await pending;
    } catch (err) {
      cancelErr = err;
    }
    expect(cancelErr).to.include({ status: 499, code: 'AI_REQUEST_ABORTED', isAborted: true });

    // Real short timeout triggers AbortController signal and throws 504 AI_UPSTREAM_TIMEOUT
    let abortedInside = false;
    let timeoutErr;
    try {
      await runWithAbortableTimeout(
        signal => new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            abortedInside = true;
            reject(new Error('aborted'));
          }, { once: true });
        }),
        25
      );
    } catch (err) {
      timeoutErr = err;
    }
    expect(abortedInside).to.equal(true);
    expect(timeoutErr).to.include({ status: 504, code: 'AI_UPSTREAM_TIMEOUT', isSoftTimeout: true });

    // SDK timeout error on editFromReference maps to 504 AI_UPSTREAM_TIMEOUT
    const png = await createPng();
    let editTimeoutErr;
    try {
      await provider.editFromReference({
        label: '眼镜',
        libraryStatus: 'missing',
        referencePngBuffer: png
      });
    } catch (err) {
      editTimeoutErr = err;
    }
    expect(editTimeoutErr).to.include({ status: 504, code: 'AI_UPSTREAM_TIMEOUT', isSoftTimeout: true });
  });
});
