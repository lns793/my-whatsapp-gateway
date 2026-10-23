const localtunnel = require('localtunnel');
const fs = require('fs');
const path = require('path');

const PORT = 3000;
let currentTunnel = null;

async function startTunnel() {
  try {
    console.log('[Tunnel] Connecting to localtunnel...');
    const tunnel = await localtunnel({
      port: PORT,
      subdomain: 'wasaas-' + Math.random().toString(36).substring(2, 8)
    });

    currentTunnel = tunnel;
    console.log('==================================================');
    console.log('🌐 PUBLIC TUNNEL URL: ' + tunnel.url);
    console.log('==================================================');

    fs.writeFileSync(path.join(__dirname, 'tunnel_url.txt'), tunnel.url);

    tunnel.on('close', () => {
      console.log('[Tunnel] Tunnel closed. Reconnecting in 3 seconds...');
      setTimeout(startTunnel, 3000);
    });

    tunnel.on('error', (err) => {
      console.error('[Tunnel Error]:', err.message);
      tunnel.close();
      setTimeout(startTunnel, 5000);
    });

  } catch (err) {
    console.error('[Tunnel Connection Error]:', err.message);
    setTimeout(startTunnel, 5000);
  }
}

startTunnel();
