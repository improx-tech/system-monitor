const { execFileSync } = require('child_process');
const path = require('path');

/**
 * Applies a uniform ad-hoc signature to macOS bundles when no Apple Developer
 * signing certificate is provided, preventing "damaged / contains malware" errors
 * caused by modifying Electron's files with identity: null on Apple Silicon.
 */
exports.default = async function macAfterPack(context) {
  if (context.electronPlatformName !== 'darwin') {
    return;
  }

  // Skip intermediate universal temp builds (x64-temp / arm64-temp) so @electron/universal sees identical CodeResources
  if (path.basename(context.appOutDir).endsWith('-temp')) {
    console.log(`ℹ️ Skipping ad-hoc signing for intermediate universal temp dir: ${context.appOutDir}`);
    return;
  }

  // Skip when real Apple Developer code signing is configured
  if (process.env.CSC_LINK || process.env.CSC_NAME) {
    console.log('ℹ️ Apple signing credentials detected; skipping ad-hoc signing.');
    return;
  }

  const appName = `${context.packager.appInfo.productFilename}.app`;
  const appPath = path.join(context.appOutDir, appName);

  console.log(`🔏 Applying ad-hoc macOS code signature to: ${appPath}`);
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath], { stdio: 'inherit' });
  console.log('✅ macOS ad-hoc code signature verified cleanly.');
};
