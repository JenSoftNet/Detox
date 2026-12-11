describe('File retries', () => {
  beforeAll(async () => {
    await device.launchApp({ newInstance: true });
  });

  it('should pass on the second attempt of the file under --retries', async () => {
    const retries = Number(process.env.DETOX_RETRIES || 0);
    const text = retries > 0 && process.env.DETOX_RERUN_INDEX === '0' ? 'Not existing' : 'Sanity';

    await element(by.text(text)).tap();
  });
});
