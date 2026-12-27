// Registers the bundled Solar icon subset (src/generated/solarIcons.json,
// built by `npm run gen:icons`). Icon is imported from '@iconify/react/offline',
// the build with no API client, so an unregistered icon renders blank instead
// of calling out to api.iconify.design. Must be imported before first render.
import { addCollection } from '@iconify/react/offline';
import solar from '../generated/solarIcons.json';

addCollection(solar as Parameters<typeof addCollection>[0]);
