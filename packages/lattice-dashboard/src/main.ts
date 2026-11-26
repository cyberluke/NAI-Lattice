import { createApp } from 'vue';
import 'dockview-vue/dist/styles/dockview.css';
import './theme/tokens.css';
import './theme/base.css';
import './theme/dockview-nai.css';
import App from './App.vue';
import { installAppearance } from './theme/appearance';

// Apply the persisted appearance (tab geometry, wordmark scale, theme tokens)
// before the first paint so a saved theme never flashes the defaults.
installAppearance();

createApp(App).mount('#app');
