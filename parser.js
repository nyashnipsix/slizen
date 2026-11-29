const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

/**
 * Парсер файлов формата .siq (SIGame)
 * Поддерживает оба формата content.xml: v3 и v4
 */
class SiqParser {
    constructor(siqPath) {
        this.siqPath = siqPath;
        this.zipContent = null;
        this.contentXml = null;
        this.imagesDir = '';
        this.audioDir = '';
        this.videoDir = '';
        
        // Закодированные имена файлов (для Range-запросов)
        this.fileMap = new Map();
    }

    /**
     * Загрузка и распаковка .siq файла
     */
    async load() {
        try {
            const buffer = fs.readFileSync(this.siqPath);
            
            // Распаковка ZIP
            const zipContent = zlib.inflateRawSync(buffer, { 
                chunkSize: 32 * 1024,
                to: 'string' 
            });

            this.zipContent = zipContent;
            
            // Извлекаем имена файлов из ZIP
            const fileNames = this._extractZipFileNames(zipContent);
            
            // Находим директории
            this.imagesDir = this._findDirectory(fileNames, 'Images');
            this.audioDir = this._findDirectory(fileNames, 'Audio');
            this.videoDir = this._findDirectory(fileNames, 'Video');
            
            // Ищем content.xml
            const xmlPath = fileNames.find(f => f.endsWith('.xml'));
            if (!xmlPath) {
                throw new Error('content.xml не найден в архиве');
            }

            // Извлекаем и декодируем XML
            this.contentXml = this._extractFileFromZip(xmlPath, zipContent);
            
            return true;
        } catch (error) {
            console.error('Ошибка при загрузке .siq:', error.message);
            throw error;
        }
    }

    /**
     * Извлекает имена файлов из ZIP-контента
     */
    _extractZipFileNames(zipContent) {
        const fileNames = [];
        let offset = 0;
        
        while (offset < zipContent.length - 30) {
            // Локальная заголовок файла
            if (zipContent.charCodeAt(offset) !== 0x50 || 
                zipContent.charCodeAt(offset + 1) !== 0x4B ||
                zipContent.charCodeAt(offset + 2) !== 0x03 ||
                zipContent.charCodeAt(offset + 3) !== 0x04) {
                offset++;
                continue;
            }

            // Читаем имя файла (пропускаем локальную заголовку и атрибуты)
            const fileNameStart = offset + 30;
            let fileNameEnd = fileNameStart;
            
            while (fileNameEnd < zipContent.length && 
                   zipContent.charCodeAt(fileNameEnd) !== 0x00) {
                fileNameEnd++;
            }

            const fileName = this._decodeFileName(zipContent.slice(fileNameStart, fileNameEnd));
            fileNames.push(fileName);
            
            // Переходим к следующему файлу (минимум 46 байт заголовка + имя файла)
            offset = fileNameEnd + 1;
        }

        return fileNames;
    }

    /**
     * Извлекает файл из ZIP по имени
     */
    _extractFileFromZip(fileName, zipContent) {
        let offset = 0;
        
        while (offset < zipContent.length - 30) {
            if (zipContent.charCodeAt(offset) !== 0x50 || 
                zipContent.charCodeAt(offset + 1) !== 0x4B ||
                zipContent.charCodeAt(offset + 2) !== 0x03 ||
                zipContent.charCodeAt(offset + 3) !== 0x04) {
                offset++;
                continue;
            }

            const fileNameStart = offset + 30;
            let fileNameEnd = fileNameStart;
            
            while (fileNameEnd < zipContent.length && 
                   zipContent.charCodeAt(fileNameEnd) !== 0x00) {
                fileNameEnd++;
            }

            const currentFileName = this._decodeFileName(zipContent.slice(fileNameStart, fileNameEnd));
            
            if (currentFileName === fileName) {
                // Читаем размер файла (4 байта, little-endian)
                let fileSize = 0;
                for (let i = 0; i < 4; i++) {
                    fileSize |= zipContent.charCodeAt(fileNameEnd + 20 + i) << (i * 8);
                }

                // Читаем данные файла
                const dataStart = fileNameEnd + 1;
                const fileData = zipContent.slice(dataStart, dataStart + fileSize);
                
                return this._decodeFileContent(fileData);
            }

            offset += fileNameEnd - fileNameStart + 1;
        }

        throw new Error(`Файл ${fileName} не найден в архиве`);
    }

    /**
     * Декодирует имя файла из ZIP (UTF-8 с BOM или CP437)
     */
    _decodeFileName(encodedName) {
        // Проверяем наличие UTF-8 заголовка (0x75 0x73 0x69 = "usi")
        if (encodedName.charCodeAt(0) === 0x75 && 
            encodedName.charCodeAt(1) === 0x73 && 
            encodedName.charCodeAt(2) === 0x69) {
            // UTF-8 с заголовком, пропускаем его
            return this._utf8Decode(encodedName.slice(3));
        } else {
            // CP437 (старый кодировщик DOS)
            return this._cp437Decode(encodedName);
        }
    }

    /**
     * Декодирует содержимое файла из ZIP
     */
    _decodeFileContent(encodedContent) {
        // Проверяем наличие UTF-8 заголовка
        if (encodedContent.charCodeAt(0) === 0x75 && 
            encodedContent.charCodeAt(1) === 0x73 && 
            encodedContent.charCodeAt(2) === 0x69) {
            return this._utf8Decode(encodedContent.slice(3));
        } else {
            // CP437
            return this._cp437Decode(encodedContent);
        }
    }

    /**
     * Декодирует строку в UTF-8
     */
    _utf8Decode(str) {
        try {
            const buffer = Buffer.from(str, 'latin1');
            return buffer.toString('utf8');
        } catch (e) {
            return str; // Возвращаем как есть при ошибке
        }
    }

    /**
     * Декодирует строку в CP437
     */
    _cp437Decode(str) {
        const cp437 = {};
        for (let i = 0; i < 256; i++) {
            if (i >= 32 && i <= 126) {
                // Асциинные символы
                cp437[i] = String.fromCharCode(i);
            } else if (i === 0 || i === 1) {
                // LF, CR
                cp437[i] = i === 0 ? '\n' : '\r';
            } else {
                // Специальные символы CP437
                const specialChars = '¡¢£¤¥¦§¨©«¬®¯°±²³´µ¶·¸¹º»¼½¾¿ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖ×ØÙÚÛÜÝÞßàáâãäåæçèéêëìíîïðñòóôõö÷øùúûüýþÿ';
                cp437[i] = specialChars[i - 32] || String.fromCharCode(i);
            }
        }

        return str.replace(/./g, char => {
            const code = char.charCodeAt(0);
            return cp437[code] || char;
        });
    }

    /**
     * Находит директорию в архиве
     */
    _findDirectory(fileNames, dirName) {
        for (const fileName of fileNames) {
            if (fileName.endsWith(`/${dirName}/`) || 
                fileName === `${dirName}/` ||
                fileName === `${dirName}`) {
                return fileName;
            }
        }
        return null;
    }

    /**
     * Парсинг content.xml v3 (старый формат)
     */
    parseV3() {
        const categories = [];
        
        // Разбиваем XML по разделителям категорий
        const categoryRegex = /===\s*(.*?)\s*===/g;
        let match;
        
        while ((match = categoryRegex.exec(this.contentXml)) !== null) {
            const categoryName = match[1].trim();
            const questions = [];
            
            // Ищем вопросы внутри категории
            const questionRegex = /(\d+)\s*:\s*(.*?)\s*\[(.*?)\]/g;
            let qMatch;
            
            while ((qMatch = questionRegex.exec(this.contentXml)) !== null) {
                const questionNumber = parseInt(qMatch[1]);
                const questionText = qMatch[2].trim();
                const answer = qMatch[3].trim();
                
                // Ищем медиа-файлы в тексте вопроса (в квадратных скобках)
                const mediaRegex = /\[(.*?)\]/g;
                let mMatch;
                const mediaFiles = [];
                
                while ((mMatch = mediaRegex.exec(questionText)) !== null) {
                    const mediaName = mMatch[1].trim();
                    
                    // Определяем тип медиа по имени файла
                    let mediaType = 'image';
                    if (mediaName.toLowerCase().endsWith('.mp4') || 
                        mediaName.toLowerCase().endsWith('.avi') ||
                        mediaName.toLowerCase().endsWith('.mov')) {
                        mediaType = 'video';
                    } else if (mediaName.toLowerCase().endsWith('.wav') ||
                               mediaName.toLowerCase().endsWith('.mp3') ||
                               mediaName.toLowerCase().endsWith('.ogg')) {
                        mediaType = 'audio';
                    }
                    
                    // Формируем путь к файлу
                    let filePath;
                    switch (mediaType) {
                        case 'image':
                            filePath = `${this.imagesDir}/${mediaName}`;
                            break;
                        case 'audio':
                            filePath = `${this.audioDir}/${mediaName}`;
                            break;
                        case 'video':
                            filePath = `${this.videoDir}/${mediaName}`;
                            break;
                    }

                    mediaFiles.push({
                        type: mediaType,
                        name: mediaName,
                        path: filePath,
                        url: `/media/${mediaName}`
                    });
                }

                questions.push({
                    number: questionNumber,
                    text: questionText,
                    answer: answer,
                    media: mediaFiles.length > 0 ? mediaFiles[0] : null
                });
            }

            if (questions.length > 0) {
                categories.push({
                    name: categoryName,
                    questions: questions,
                    type: 'normal' // По умолчанию нормальный вопрос
                });
            }
        }

        return categories;
    }

    /**
     * Парсинг content.xml v4 (новый формат)
     */
    parseV4() {
        const categories = [];
        
        // Ищем начало XML
        let xmlContent = this.contentXml.trim();
        
        // Удаляем BOM если есть
        if (xmlContent.charCodeAt(0) === 0xFEFF) {
            xmlContent = xmlContent.slice(1);
        }

        // Парсим с помощью простого regex-парсера
        const categoryRegex = /<category[^>]*name="([^"]*)"[^>]*>([\s\S]*?)<\/category>/g;
        
        let catMatch;
        while ((catMatch = categoryRegex.exec(xmlContent)) !== null) {
            const categoryName = catMatch[1];
            const categoryContent = catMatch[2];
            
            // Ищем тип вопроса (cat, bagcat, auction, sponsored, noRisk, final)
            let questionType = 'normal';
            const typeRegex = /<type[^>]*name="([^"]*)"/;
            const typeMatch = categoryContent.match(typeRegex);
            if (typeMatch) {
                questionType = typeMatch[1];
            }

            // Ищем вопросы внутри категории
            const questions = [];
            const questionRegex = /<question[^>]*number="(\d+)"[^>]*>([\s\S]*?)<\/question>/g;
            
            let qMatch;
            while ((qMatch = questionRegex.exec(categoryContent)) !== null) {
                const questionNumber = parseInt(qMatch[1]);
                const questionContent = qMatch[2];

                // Ищем текст вопроса
                let questionText = '';
                const textRegex = /<text[^>]*>([\s\S]*?)<\/text>/;
                const textMatch = questionContent.match(textRegex);
                if (textMatch) {
                    questionText = textMatch[1].trim();
                }

                // Ищем ответы
                let answers = [];
                const answerRegex = /<answer[^>]*>([\s\S]*?)<\/answer>/g;
                let aMatch;
                
                while ((aMatch = answerRegex.exec(questionContent)) !== null) {
                    answers.push(aMatch[1].trim());
                }

                // Ищем медиа-файлы
                const mediaFiles = [];
                const mediaRegex = /<media[^>]*type="([^"]*)"[^>]*name="([^"]*)"/g;
                let mMatch;
                
                while ((mMatch = mediaRegex.exec(questionContent)) !== null) {
                    const mediaType = mMatch[1];
                    const mediaName = mMatch[2];

                    // Определяем директорию по типу медиа
                    let filePath;
                    switch (mediaType.toLowerCase()) {
                        case 'image':
                            filePath = `${this.imagesDir}/${mediaName}`;
                            break;
                        case 'audio':
                            filePath = `${this.audioDir}/${mediaName}`;
                            break;
                        case 'video':
                            filePath = `${this.videoDir}/${mediaName}`;
                            break;
                    }

                    mediaFiles.push({
                        type: mediaType,
                        name: mediaName,
                        path: filePath,
                        url: `/media/${mediaName}`
                    });
                }

                questions.push({
                    number: questionNumber,
                    text: questionText,
                    answers: answers.length > 0 ? answers : [questionText], // Если нет ответов, используем текст как ответ
                    media: mediaFiles.length > 0 ? mediaFiles[0] : null,
                    type: questionType
                });
            }

            if (questions.length > 0) {
                categories.push({
                    name: categoryName,
                    questions: questions,
                    type: questionType
                });
            }
        }

        return categories;
    }

    /**
     * Определение версии формата XML
     */
    detectVersion() {
        // Проверяем наличие элементов v4
        if (this.contentXml.includes('<params>') || 
            this.contentXml.includes('<category') && this.contentXml.includes('<question')) {
            return 'v4';
        } else {
            return 'v3';
        }
    }

    /**
     * Парсинг файла .siq
     */
    parse() {
        if (!this.contentXml) {
            throw new Error('content.xml не загружен');
        }

        const version = this.detectVersion();
        
        console.log(`Парсинг content.xml версии: ${version}`);
        
        return version === 'v4' ? this.parseV4() : this.parseV3();
    }

    /**
     * Получение файла по URL (с поддержкой Range)
     */
    getFileByUrl(url) {
        // Извлекаем имя файла из URL
        const fileName = url.replace('/media/', '');
        
        // Ищем файл в архиве
        for (const fileNameInZip of this._extractZipFileNames(this.zipContent)) {
            if (fileNameInZip.endsWith(fileName) || 
                fileNameInZip === fileName) {
                
                return {
                    path: fileNameInZip,
                    url: url,
                    realPath: fileNameInZip // Для Range-запросов
                };
            }
        }

        return null;
    }
}

module.exports = SiqParser;
