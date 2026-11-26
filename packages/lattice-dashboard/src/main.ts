import { createApp } from 'vue';
import 'dockview-vue/dist/styles/dockview.css';
import './theme/tokens.css';
import './theme/base.css';
import './theme/dockview-nai.css';
import './theme/workspace.css';
import App from './App.vue';
import { installAppearance } from './theme/appearance';

// Apply the persisted Saigon appearance before the first paint so the window
// never flashes the stylesheet defaults over a saved theme.
installAppearance();
createApp(App).mount('#app');
