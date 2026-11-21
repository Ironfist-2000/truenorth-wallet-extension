// Website payments ("Pay with NORTH" buttons and truenorth: links) are opt-in: the scripts that let pages ask
// for a payment (provider.js, bridge.js) are registered only while the user has turned the feature on in
// Settings and Chrome has granted these origins (optional host permissions).
export const SITE_ORIGINS = ['https://*/*', 'http://localhost/*', 'http://127.0.0.1/*'];
