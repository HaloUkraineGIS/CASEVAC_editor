/**
 * Підписи медичних працівників для експортів.
 *
 * Скани лежать у `public/signatures/` (фон уже прозорий — оброблено
 * одноразово окремим скриптом, див. журнал) і віддаються як статика.
 * Відповідність «доменне значення медика → файл»:
 * Нікітіна Тетяна → Tetyana_Nikitina.png
 * Домбровський Віталій → Vitalii_Dombrovskyi.png
 * Наталія Ободець → Nataliia_Obodets.png
 * Дарія Гусар → Daria_Husar.png
 * Давидов Владіслав → Vladislav_Davydov.png
 * Хайле Даніель → Daniel_Haile.png
 * Приходько Сергій → Serhiy_Prykhodko.png
 *
 * Невідоме ім'я → null: експорт лишає порожній рядок, як раніше.
 */

/** Нормалізоване ім'я медика → файл підпису. Ключі вже нормалізовані. */
const SIGNATURE_FILES: Record<string, string> = {
  'нікітіна тетяна': 'Tetyana_Nikitina.png',
  'домбровський віталій': 'Vitalii_Dombrovskyi.png',
  'наталія ободець': 'Nataliia_Obodets.png',
  'дарія гусар': 'Daria_Husar.png',
  'давидов владіслав': 'Vladislav_Davydov.png',
  'хайле даніель': 'Daniel_Haile.png',
  'приходько сергій': 'Serhiy_Prykhodko.png',
};

/** Нормалізація імені для зіставлення з мапінгом (регістр, пробіли, ё/е). */
export function normalizeMedicName(name: string): string {
  return name
    .normalize('NFC')
    .trim()
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\s+/g, ' ');
}

/** Файл підпису для медика або null, якщо відповідності немає. */
export function signatureFileFor(medicName: string | undefined | null): string | null {
  if (!medicName) return null;
  return SIGNATURE_FILES[normalizeMedicName(medicName)] ?? null;
}

/** URL підпису (через базовий шлях застосунку) або null. */
export function signatureUrlFor(medicName: string | undefined | null): string | null {
  const file = signatureFileFor(medicName);
  if (!file) return null;
  const base = import.meta.env.BASE_URL || '/';
  return `${base.endsWith('/') ? base : `${base}/`}signatures/${file}`;
}

const warnedNames = new Set<string>();

function warnOnce(message: string, key: string): void {
  if (warnedNames.has(key)) return;
  warnedNames.add(key);
  console.warn(message);
}

/** Кеш завантажень: ім'я (нормалізоване) → картинка або null. */
const imageCache = new Map<string, Promise<HTMLImageElement | null>>();

/**
 * Завантажити підпис медика як зображення для canvas.
 * Повертає null, якщо відповідності немає або файл не завантажився.
 */
export function loadSignatureImage(medicName: string | undefined | null): Promise<HTMLImageElement | null> {
  const key = normalizeMedicName(medicName ?? '');
  const cached = imageCache.get(key);
  if (cached) return cached;

  const promise = (async (): Promise<HTMLImageElement | null> => {
    const url = signatureUrlFor(medicName);
    if (!url) return null;
    try {
      const image = await new Promise<HTMLImageElement>((resolve, reject) => {
        const element = new Image();
        element.onload = () => resolve(element);
        element.onerror = () => reject(new Error(`HTTP load failed: ${url}`));
        element.src = url;
      });
      if (!image.naturalWidth || !image.naturalHeight) {
        warnOnce(`Підпис медика «${medicName}»: файл пошкоджено (${url}).`, `bad:${key}`);
        return null;
      }
      return image;
    } catch {
      warnOnce(`Підпис медика «${medicName}» не знайдено або не завантажився (${url}).`, `missing:${key}`);
      return null;
    }
  })();

  imageCache.set(key, promise);
  return promise;
}

/** PNG-підпис для вставки в DOCX: байти та розміри в пікселях. */
export interface SignaturePng {
  bytes: ArrayBuffer;
  width: number;
  height: number;
}

/**
 * Завантажити підпис медика як PNG-байти для DOCX.
 * Розміри читаються з IHDR без сторонніх залежностей.
 */
export async function loadSignaturePng(
  medicName: string | undefined | null,
): Promise<SignaturePng | null> {
  const key = normalizeMedicName(medicName ?? '');
  const url = signatureUrlFor(medicName);
  if (!url) return null;
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const bytes = await response.arrayBuffer();
    const view = new DataView(bytes);
    if (bytes.byteLength < 24 || view.getUint32(0) !== 0x89504e47) {
      throw new Error('не PNG');
    }
    const width = view.getUint32(16);
    const height = view.getUint32(20);
    if (!width || !height) throw new Error('порожні розміри');
    return { bytes, width, height };
  } catch {
    warnOnce(`Підпис медика «${medicName}» не знайдено або не завантажився (${url}).`, `missing:${key}`);
    return null;
  }
}
