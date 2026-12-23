import { createRoot } from 'react-dom/client'
import '@xyflow/react/dist/style.css'
import '@fontsource-variable/dm-sans/wght.css'
import '@fontsource/ibm-plex-mono/latin-500.css'
import './style.css'
import { SourceAsset } from './source'
import { Workbench } from './Workbench'
import './workbench.css'

createRoot(document.getElementById('root')!).render(<Workbench><SourceAsset/></Workbench>)
