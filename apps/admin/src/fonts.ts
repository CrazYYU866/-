// Шрифт Onest (OFL-1.1) из того же пакета, что и в мобильных приложениях; файлы входят в сборку админки, внешних запросов нет.
import r400 from '@expo-google-fonts/onest/400Regular/Onest_400Regular.ttf?url';
import r600 from '@expo-google-fonts/onest/600SemiBold/Onest_600SemiBold.ttf?url';
import r700 from '@expo-google-fonts/onest/700Bold/Onest_700Bold.ttf?url';
import r800 from '@expo-google-fonts/onest/800ExtraBold/Onest_800ExtraBold.ttf?url';

const faces: [string, number][] = [[r400, 400], [r600, 600], [r700, 700], [r800, 800]];
const css = faces
  .map(([src, w]) => `@font-face{font-family:'Onest';src:url('${src}') format('truetype');font-weight:${w};font-style:normal;font-display:swap}`)
  .join('\n') + "\n@font-face{font-family:'Onest';src:url('" + r600 + "') format('truetype');font-weight:500;font-style:normal;font-display:swap}";
const style = document.createElement('style');
style.textContent = css;
document.head.appendChild(style);
