// App entry. The crypto polyfill must load before anything imports Gun SEA or
// libsignal, because both read globalThis.crypto when their modules load.
import './src/db/polyfills';
// Lain answers the assistant panel even when no screen is open (docs/PLAN-3d-widget.md §2).
import './src/features/lain/headless';
// Desktop: plugin tools from lain-server (nothing on the phone).
import './src/desktop/plugins';
import { registerRootComponent } from 'expo';
import App from './src/app/App';

registerRootComponent(App);
