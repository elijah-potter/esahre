const icons = { 16: 'icon16.png', 32: 'icon32.png', 48: 'icon48.png', 128: 'icon128.png' }

export default {
  manifest_version: 3 as const,
  name: 'Hermes PR Review',
  version: '0.3.1',
  description: 'Review a GitHub pull request with Hermes, then open the same session in Chrome Split View.',
  minimum_chrome_version: '155',
  icons,
  action: { default_title: 'Hermes PR Review settings', default_icon: icons },
  options_ui: { page: 'src/options/index.html', open_in_tab: true },
  permissions: ['storage', 'alarms'],
  host_permissions: ['https://github.com/*'],
  optional_host_permissions: ['https://*/*', 'http://localhost/*', 'http://127.0.0.1/*', 'http://[::1]/*'],
  background: { service_worker: 'src/background/index.ts', type: 'module' as const },
  // GitHub can navigate to a PR without a full page load.
  content_scripts: [
    {
      matches: ['https://github.com/*'],
      js: ['src/content/index.ts'],
      css: ['src/content/pr-layout.css'],
      run_at: 'document_idle' as const,
    },
  ],
}
