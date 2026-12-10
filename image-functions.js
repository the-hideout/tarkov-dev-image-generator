const path = require('path');

const sharp = require('sharp');
const htmlEntities = require('html-entities');
const { addDropShadowRaw } = require('./add-drop-shadow.mjs');

process.env.FONTCONFIG_PATH = path.join(__dirname, 'fonts');

const colors = {
    black: {r: 0, g: 0, b: 0, alpha: 77/255},
    blue: {r: 28, g: 65, b: 86, alpha: 77/255},
    default: {r: 127, g: 127, b: 127, alpha: 77/255},
    green: {r: 21, g: 45, b: 0, alpha: 77/255},
    grey: {r: 29, g: 29, b: 29, alpha: 77/255},
    orange: {r: 60, g: 25, b: 0, alpha: 77/255},
    red: {r: 109, g: 36, b: 24, alpha: 77/255},
    violet: {r: 76, g: 42, b: 85, alpha: 77/255},
    yellow: {r: 104, g: 102, b: 40, alpha: 77/255},
};

const imageSizes = {
    icon: {
        append: 'icon',
        field: 'icon_link',
        format: 'webp',
        api: 'iconLink',
    },
    'base-image': {
        append: 'base-image',
        field: 'base_image_link',
        format: 'webp',
        api: 'baseImageLink'
    },
    'grid-image': {
        append: 'grid-image',
        field: 'grid_image_link',
        format: 'webp',
        api: 'gridImageLink',
    },
    image: {
        append: 'image',
        field: 'image_link',
        format: 'webp',
        api: 'inspectImageLink',
    },
    '512': {
        append: '512',
        field: 'image_512_link',
        format: 'webp',
        api: 'image512pxLink',
    },
    '8x': {
        append: '8x',
        field: 'image_8x_link',
        format: 'webp',
        formatOptions: {lossless: true},
        api: 'image8xLink',
    },
};

const imageFormats = {
    jpg: {
        contentType: 'image/jpeg',
    },
    png: {
        contentType: 'image/png',
    },
    webp: {
        contentType: 'image/webp',
    }
};
for (const imgSize of Object.values(imageSizes)) {
    imgSize.contentType = imageFormats[imgSize.format].contentType;
}

// Intermediate images are passed between sharp pipelines as raw, uncompressed
// pixels ({data, info}) instead of PNG buffers. PNG is lossless, so the pixels
// are identical, but this skips a zlib encode + decode at every step.
const rawOptions = (info) => ({
    raw: {width: info.width, height: info.height, channels: info.channels},
});

const fromRaw = (image) => sharp(image.data, rawOptions(image.info));

const toRaw = (image) => image.raw().toBuffer({resolveWithObject: true});

// Static assets and derived images that only depend on size/color are built
// once per process. Promises are cached so concurrent callers share the work.
const memoize = (fn) => {
    const cache = new Map();
    return (key, ...args) => {
        if (!cache.has(key)) {
            const promise = fn(...args);
            promise.catch(() => cache.delete(key));
            cache.set(key, promise);
        }
        return cache.get(key);
    };
};

const cachedAsset = memoize((filename) => sharp(path.join(__dirname, filename)).toBuffer());
const readAsset = (filename) => cachedAsset(filename, filename);

// Returns the source image's pixels as a new sharp instance (so callers'
// instances are never modified), with any pending operations applied.
// This is an uncompressed PNG rather than raw pixels because libvips' resize
// rounds slightly differently for raw input, and we want output identical to
// what PNG sources have always produced. It is also always lossless, even when
// the source is a lossy format.
const getSharp = async (input) => {
    if (typeof input === 'string') {
        return sharp(input);
    }
    if (input.constructor.name === 'Jimp') {
        return sharp(await input.getBufferAsync(Jimp.AUTO));
    }
    return sharp(await input.clone().png({compressionLevel: 0}).toBuffer());
};

const getShadow = async (image) => {
    return addDropShadowRaw(await toRaw(image), {opacity: 0.8, offsetX: 1, offsetY: 1});
};

const buildChecks = async (width, height, itemColor) => {
    const background = await sharp({create: {
        width: width,
        height: height,
        channels: 4,
        background: itemColor
    }}).png().toBuffer();
    return toRaw(sharp({create: {
        width: width,
        height: height,
        channels: 4,
        background: {r: 0, g: 0, b: 0, alpha: 1},
    }}).composite([
        {
            input: await readAsset('grid_cell.png'),
            tile: true,
            gravity: 'southwest',
        },
        {
            input: background,
        }
    ]));
};
const cachedChecks = memoize(buildChecks);

const getChecks = async (width, height, itemBackgroundColor) => {
    const itemColor = colors[itemBackgroundColor];
    if (!itemColor){
        return Promise.reject(new Error(`No background color found for ${itemBackgroundColor}`));
    }
    return cachedChecks(`${width}x${height}:${itemBackgroundColor}`, width, height, itemColor);
};

const buildBorder = async (width, height) => {
    const canvas = sharp({create: {
        width: width,
        height: height,
        channels: 4,
        background: {r: 0, g: 0, b: 0, alpha: 0},
    }});
    canvas.extract({left: 1, top: 1, width: width - 2, height: height - 2});
    canvas.extend({top: 1, right: 1, bottom: 1, left: 1, background: {r: 73, g: 81, b: 84, alpha: 1}});
    return toRaw(canvas);
};
const cachedBorder = memoize(buildBorder);

const getBorder = (width, height) => cachedBorder(`${width}x${height}`, width, height);

// Item image (with shadow) over the checkered background, then the border.
const composeOnBackground = async (itemImage, width, height, itemBackgroundColor) => {
    const [checks, border] = await Promise.all([
        getChecks(width, height, itemBackgroundColor),
        getBorder(width, height),
    ]);
    const withItemImage = await toRaw(fromRaw(checks).composite([{
        input: itemImage.data,
        ...rawOptions(itemImage.info),
    }]));
    return toRaw(fromRaw(withItemImage).composite([{
        input: border.data,
        ...rawOptions(border.info),
    }]));
};

const getItemGridSize = (item) => {
    if (item.width && item.height) {
        return {width: (item.width * 63) + 1, height: (item.height * 63) + 1};
    }
    return false;
};

const resizeToGrid = async (image, item) => {
    if (image.constructor.name === 'Sharp') {
        image = await image.metadata();
    } else {
        image = image.bitmap;
    }
    const gridSize = getItemGridSize(item);
    if (gridSize) {
        if (image.width !== gridSize.width || image.height !== gridSize.height) {
            return gridSize;
        }
    }
    return false;
};

// The item name ("Caption") on grid images is laid out the way the game's
// inventory grid item view does it. The game draws it with TextMeshPro using:
//   - font asset "Bender Outline SDF" (Bender Regular), size 11, character spacing -4
//   - a text box spanning the cell width minus 2px on each side, 1px below the top
//   - right/top alignment, no word wrapping, overflow mode "Truncate"
//   - white text (vertex, face and material colors are all white)
// The game's border comes from its SDF material (outline 0.1, underlay dilate
// 0.6): about 0.7px of solid black outside the glyph, then a soft fade. A
// 1.35px stroke painted behind the fill (0.675px outside) approximates the solid
// part; the fade can't be reproduced with an SVG stroke.
// Glyph advances, kerning and font-level spacing come from that font asset
// (fonts/bender-grid-caption-metrics.json); they match fonts/Bender.otf.
const captionMetrics = require('./fonts/bender-grid-caption-metrics.json');
const caption = {
    fontSize: 11,
    characterSpacing: -4,
    insetX: 2,
    top: 1,
};
// TextMeshPro: glyph metrics scale with fontSize / pointSize; spacing values are in 1/100 em
const captionScale = caption.fontSize / captionMetrics.pointSize;
const captionSpacing = (captionMetrics.normalSpacingOffset + caption.characterSpacing) * caption.fontSize * 0.01;
const captionBaseline = caption.top + captionMetrics.ascentLine * captionScale;

// .NET char.IsWhiteSpace, which TextMeshPro uses to find word breaks
const isWhiteSpace = (cp) => (cp >= 0x09 && cp <= 0x0D) || cp === 0x20 || cp === 0x85 || cp === 0xA0 || cp === 0x1680
    || (cp >= 0x2000 && cp <= 0x200A) || cp === 0x2028 || cp === 0x2029 || cp === 0x202F || cp === 0x205F || cp === 0x3000;
// characters TextMeshPro never breaks at (no-break spaces/hyphen, word joiner)
const nonBreaking = new Set([0xA0, 0x2007, 0x2011, 0x202F, 0x2060]);
const isBreakOpportunity = (cp) => (isWhiteSpace(cp) || cp === 0x200B || cp === 0x2D || cp === 0xAD) && !nonBreaking.has(cp);

// Characters missing from the game's font asset are drawn by the game from
// fallback fonts we don't have metrics for; approximate their advance by
// measuring the glyph as rendered here.
const measuredAdvances = new Map();
const getCaptionAdvance = async (character) => {
    const advance = captionMetrics.advances[character.codePointAt(0)];
    if (advance !== undefined) {
        return advance;
    }
    if (!measuredAdvances.has(character)) {
        measuredAdvances.set(character, sharp(Buffer.from(
            `<svg><text x="0" y="${captionMetrics.pointSize}" font-family="Bender" font-size="${captionMetrics.pointSize}px">${htmlEntities.encode(character)}</text></svg>`
        )).metadata().then(meta => meta.width));
    }
    return measuredAdvances.get(character);
};

// Returns the visible glyphs of the name as TextMeshPro would place them in a
// cell of the given width: [{character, x}], x being the glyph origin.
const layoutCaption = async (text, cellWidth) => {
    const characters = Array.from(text);
    const advances = await Promise.all(characters.map(getCaptionAdvance));
    const areaWidth = cellWidth - (caption.insetX * 2) + 0.0001;
    const glyphs = [];
    let pen = 0;
    let end = characters.length;
    // index of the last character kept if the text overflows
    let truncateAfter = -1;
    let firstWord = true;
    for (let i = 0; i < characters.length; i++) {
        const cp = characters[i].codePointAt(0);
        const visible = !isWhiteSpace(cp) && cp !== 0x200B && cp !== 0xAD;
        if (visible && pen + (advances[i] * captionScale) > areaWidth) {
            end = truncateAfter + 1;
            break;
        }
        const kerning = (i + 1 < characters.length && captionMetrics.kerning[`${cp},${characters[i + 1].codePointAt(0)}`]?.[1]) || 0;
        const x = pen;
        pen += ((advances[i] + kerning) * captionScale) + captionSpacing;
        glyphs.push({character: characters[i], x, visible, xAdvance: pen});
        // overflowing text is cut after the last word break that fit, or within
        // the first word after the last character that fit
        if (isBreakOpportunity(cp)) {
            truncateAfter = i;
            firstWord = false;
        } else if (firstWord) {
            truncateAfter = i;
        }
    }
    const kept = glyphs.slice(0, end).filter(glyph => glyph.visible);
    if (kept.length === 0) {
        return [];
    }
    // right-aligned on the last visible glyph, ignoring its trailing spacing
    const lineWidth = kept[kept.length - 1].xAdvance - captionSpacing;
    const left = cellWidth - caption.insetX - lineWidth;
    return kept.map(glyph => ({character: glyph.character, x: left + glyph.x}));
};

const getCaptionImage = async (text, cellWidth) => {
    const glyphs = await layoutCaption(text, cellWidth);
    if (glyphs.length === 0) {
        return false;
    }
    const height = Math.ceil(captionBaseline - (captionMetrics.descentLine * captionScale)) + 2;
    // one <text> per glyph so the renderer applies exactly these positions
    const textElements = glyphs.map(glyph => {
        return `<text x="${glyph.x.toFixed(4)}" y="${captionBaseline.toFixed(4)}">${htmlEntities.encode(glyph.character)}</text>`;
    }).join('');
    const svgText = `
        <svg xmlns="http://www.w3.org/2000/svg" width="${cellWidth}" height="${height}">
            <style>
                text {
                    font-size: ${caption.fontSize}px;
                    font-family: Bender;
                    font-weight: normal;
                    fill: #ffffff;
                    paint-order: stroke;
                    stroke: #000000;
                    stroke-width: 1.35px;
                    stroke-linecap: butt;
                    stroke-linejoin: miter;
                }
            </style>
            ${textElements}
        </svg>
    `;
    return sharp(Buffer.from(svgText)).png();
};

const addImageMeta = (image, item, imageType) => {
    image.withMetadata({
        exif: {
            IFD0: {
                Software: 'tarkov-dev-image-generator',
                ID: item.id,
                Name: item.name,
                ShortName: item.shortName,
                ImageType: imageType,
                XPSubject: item.id,
                XPTitle: item.name,
                XPComment: item.shortName,
                XPKeywords: imageType,
            }
        }
    });
};

const outputFormat = (image, imageType, item) => {
    const size = imageSizes[imageType];
    if (!size) {
        return Promise.reject(new Error(`${imageType} is not a valid image type`));
    }
    if (item) {
        addImageMeta(image, item, imageType);
    }
    const defaultFormatOptions = {
        jpg: {quality: 100, chromaSubsampling: '4:4:4'},
        png: {compressionLevel: 9},
        webp: {lossless: true},
    };
    const format = size.format;
    const options = size.formatOptions || defaultFormatOptions[format];
    if (format === 'jpg') {
        return image.jpeg(options);
    }
    if (format === 'png') {
        return image.png(options);
    }
    if (format === 'webp') {
        return image.webp(options);
    }
    return Promise.reject(new Error(`Unrecognized image format: ${format}`));
};

const createIcon = async (sourceImage, item) => {
    sourceImage = await getSharp(sourceImage);
    const metadata = await sourceImage.metadata();

    if (metadata.width < 64 || metadata.height < 64) {
        return Promise.reject(new Error(`Source image is ${metadata.width}x${metadata.height}; icon requires at least 64x64`));
    }
    if (metadata.width !== 64 || metadata.height !== 64) {
        sourceImage = sourceImage.resize(64, 64, {fit: 'inside'});
    }
    sourceImage = await getShadow(sourceImage);
    const icon = fromRaw(await composeOnBackground(sourceImage, 64, 64, item.backgroundColor));
    //return icon.jpeg({quality: 100, chromaSubsampling: '4:4:4'});
    return outputFormat(icon, 'icon');
};

const createGridImage = async (sourceImage, item) => {
    let gridSize = getItemGridSize(item);
    if (!gridSize) {
        return Promise.reject(new Error(`Dimensions missing for ${item.name} ${item.id}`));
    }

    sourceImage = await getSharp(sourceImage);
    const metadata = await sourceImage.metadata();

    if (metadata.width !== gridSize.width || metadata.height !== gridSize.height) {
        if (metadata.width < gridSize.width || metadata.height < gridSize.height) {
            return Promise.reject(new Error(`Source image is ${metadata.width}x${metadata.height}; grid image requires at least ${gridSize.width}x${gridSize.height}`));
        }
        sourceImage = sourceImage.resize(gridSize.width, gridSize.height, {fit: 'inside'});
    }
    sourceImage = await getShadow(sourceImage);

    let gridImage = fromRaw(await composeOnBackground(sourceImage, gridSize.width, gridSize.height, item.backgroundColor));

    let shortName = false;
    if (item.shortName) {
        try {
            shortName = String(item.shortName);
            if (item.types && item.types.includes('preset')) {
                shortName = shortName.replace(/ (?:Default|По умолчанию|Por defecto|Par défaut|Výchozí|Alapértelmezett)$/, '')
            }
            shortName = shortName.replace(/\r/g, '').replace(/\n/g, '').trim();
        } catch (error) {
            console.log(`Error trimming shortName ${shortName} for ${JSON.stringify(item)}`);
            shortName = false;
        }
    } else {
        console.log(`No shortName for ${JSON.stringify(item)}`);
    }
    const captionImage = shortName && await getCaptionImage(shortName, gridSize.width);
    if (captionImage) {
        // the caption image is cell-wide and positioned from the cell's top left
        const text = await toRaw(captionImage);
        gridImage.composite([{
            input: text.data,
            ...rawOptions(text.info),
            top: 0,
            left: 0,
        }]);
    }

    //return gridImage.jpeg({quality: 100, chromaSubsampling: '4:4:4'});
    return outputFormat(gridImage, 'grid-image');
};

const canCreateBaseImage = async (image, item) => {
    const targetSize = getItemGridSize(item);
    if (!targetSize) {
        return false;
    }
    let metadata;
    if (typeof image === 'string') {
        metadata = await (await getSharp(image)).metadata();
    } else if (typeof image === 'object') {
        if (image.constructor.name === 'Sharp') {
            metadata = await image.metadata();
        } else if (image.constructor.name === 'Jimp') {
            metadata = image.bitmap;
        }
    }
    if (metadata.width === targetSize.width && metadata.height === targetSize.height) {
        return true;
    }
    return false;
};

const createBaseImage = async (image, item) => {
    image = await getSharp(image);
    const metadata = await image.metadata();
    if (!item.width || !item.height) {
        return Promise.reject(new Error(`Dimensions missing for ${item.name} ${item.id}`));
    }

    const resize = await resizeToGrid(image, item);
    if (resize) {
        if (metadata.width < resize.width || metadata.height < resize.height) {
            return Promise.reject(new Error(`Source image is ${metadata.width}x${metadata.height}; base image requires at least ${resize.width}x${resize.height}`));
        }
        image.resize(resize.width, resize.height, {fit: 'contain'});
    }

    //return image.png({compressionLevel: 9});
    return outputFormat(image, 'base-image');
};

const canCreateInspectImage = async (image) => {
    if (typeof image === 'string') {
        image = await (await getSharp(image)).metadata();
    } else if (typeof image === 'object') {
        if (image.constructor.name === 'Sharp') {
            image = await image.metadata();
        } else if (image.constructor.name === 'Jimp') {
            image = image.bitmap;
        }
    }
    if (image.width >= 512 || image.height >= 350) {
        return true;
    }
    return false;
};

const createInspectImage = async(sourceImage, item) => {
    sourceImage = await getSharp(sourceImage);
    const metadata = await sourceImage.metadata();

    if (!await canCreateInspectImage(metadata)) {
        return Promise.reject(new Error(`Source image for ${item.name} ${item.id} is not large enough; must be at least 512px wide or 350px tall`));
    }

    if (metadata.width > 512 || metadata.height > 350) {
        sourceImage.resize(512, 350, {fit: 'inside'});
    }

    const inspectImage = sharp(await readAsset('background.png'));

    const itemImage = await toRaw(sourceImage);
    inspectImage.composite([{input: itemImage.data, ...rawOptions(itemImage.info)}]);

    //return inspectImage.jpeg({quality: 100});
    return outputFormat(inspectImage, 'image');
};

const canCreate512Image = async (image) => {
    if (typeof image === 'string') {
        image = await (await getSharp(image)).metadata();
    } else if (typeof image === 'object') {
        if (image.constructor.name === 'Sharp') {
            image = await image.metadata();
        } else if (image.constructor.name === 'Jimp') {
            image = image.bitmap;
        }
    }
    if (image.width >= 512 || image.height >= 512) {
        return true;
    }
    return false;
};

const create512Image = async (image, item) => {
    image = await getSharp(image);
    const metadata = await image.metadata();

    if (!await canCreate512Image(metadata)) {
        return Promise.reject(new Error(`Source image for ${item.name} ${item.id} is not large enough; must be at least 512px wide or tall`));
    }

    if (metadata.width > 512 || metadata.height > 512) {
        image.resize(512, 512, {fit: 'inside'});
    }

    //return image.webp({lossless: true});
    return outputFormat(image, '512');
};


const get8xSize = item => {
    const gridSize = getItemGridSize(item);
    if (gridSize) {
        return {width: gridSize.width * 8, height: gridSize.height * 8};
    }
    return false;
};

const canCreate8xImage = async (image, item) => {
    const targetSize = get8xSize(item);
    if (!targetSize) {
        return false;
    }
    if (typeof image === 'string') {
        image = await (await getSharp(image)).metadata();
    } else if (typeof image === 'object') {
        if (image.constructor.name === 'Sharp') {
            image = await image.metadata();
        } else if (image.constructor.name === 'Jimp') {
            image = image.bitmap;
        }
    }
    if (image.width === targetSize.width && image.height === targetSize.height) {
        return true;
    }
    return false;
};

const create8xImage = async (image, item) => {
    if (!item.width || !item.height) {
        return Promise.reject(new Error(`Dimensions missing for ${item.name} ${item.id}`));
    }
    image = await getSharp(image);
    const metadata = await image.metadata();
    if (!await canCreate8xImage(image, item)) {
        const targetSize = get8xSize(item);
        return Promise.reject(new Error(`Source image for ${item.name} ${item.id} is invalid for 8x; it is ${metadata.width}x${metadata.height} but must be ${targetSize.width}x${targetSize.height}`));
    }
    //return image.webp({lossless: true});
    return outputFormat(image, '8x');
};

const getImageName = (item, imageSize) => {
    if (!imageSizes[imageSize]) {
        throw new Error(`${imageSize} is not a valid image size`);
    }
    return `${item.id}-${imageSizes[imageSize].append}.${imageSizes[imageSize].format}`;
};

const imageTypeFunctions = {
    icon: createIcon,
    'base-image': createBaseImage,
    'grid-image': createGridImage,
    'image': createInspectImage,
    '512': create512Image,
    '8x': create8xImage,
};

const createImage = async (imageType, image, item) => {
    if (!imageTypeFunctions[imageType]) {
        return Promise.reject(new Error(`${imageType} is not a valid image type`));
    }
    return imageTypeFunctions[imageType](image, item);
};

module.exports = {
    colors: colors,
    imageSizes: imageSizes,
    createImage: createImage,
    createIcon: createIcon,
    createGridImage: createGridImage,
    createBaseImage: createBaseImage,
    createInspectImage: createInspectImage,
    create512Image: create512Image,
    create8xImage: create8xImage,
    canCreateBaseImage: canCreateBaseImage,
    canCreate512Image: canCreate512Image,
    canCreateInspectImage: canCreateInspectImage,
    get8xSize: get8xSize,
    canCreate8xImage: canCreate8xImage,
    getImageName: getImageName,
    getItemGridSize: getItemGridSize,
};
