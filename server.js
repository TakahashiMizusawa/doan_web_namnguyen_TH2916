require('dotenv').config();

const mysql = require('mysql2');
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

const app = express();

// ========================================
// 1. CẤU HÌNH CORS
// ========================================

const allowedOrigins = (process.env.FRONTEND_URL || '')
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean);

app.use(cors({
    origin: (origin, callback) => {
        if (!origin) {
            return callback(null, true);
        }

        if (allowedOrigins.includes(origin)) {
            return callback(null, true);
        }

        if (/^https:\/\/[a-z0-9-]+\.netlify\.app$/i.test(origin)) {
            return callback(null, true);
        }

        return callback(new Error('Domain không được phép truy cập API'));
    }
}));

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ========================================
// 2. CẤU HÌNH LƯU ẢNH TRONG AIVEN MYSQL
// ========================================

// Không lưu ảnh trên ổ đĩa Render.
// Multer lưu ảnh tạm thời trong RAM.
const upload = multer({
    storage: multer.memoryStorage(),

    limits: {
        fileSize: 5 * 1024 * 1024
    },

    fileFilter: (req, file, cb) => {
        if (!file.mimetype || !file.mimetype.startsWith('image/')) {
            return cb(new Error('Chỉ chấp nhận file hình ảnh!'));
        }

        cb(null, true);
    }
});

// Giữ khả năng phục vụ các file tĩnh cũ trong public.
app.use(express.static(path.join(__dirname, 'public')));

// Tương thích với ảnh cũ còn nằm trong public/uploads.
app.use('/uploads', express.static(
    path.join(__dirname, 'public', 'uploads')
));

// ========================================
// 3. KẾT NỐI DATABASE AIVEN MYSQL
// ========================================

const requiredEnv = [
    'DB_HOST',
    'DB_USER',
    'DB_PASSWORD',
    'DB_PORT',
    'DB_NAME',
    'DB_SSL_CA'
];

for (const key of requiredEnv) {
    if (!process.env[key]) {
        throw new Error(`Thiếu biến môi trường: ${key}`);
    }
}

// Đọc CA Certificate của Aiven.
const caPath = path.resolve(process.env.DB_SSL_CA);

if (!fs.existsSync(caPath)) {
    throw new Error(`Không tìm thấy CA Certificate: ${caPath}`);
}

const caCertificate = fs.readFileSync(caPath, 'utf8');

// Tạo connection pool.
const connection = mysql.createPool({
    host: process.env.DB_HOST,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    port: Number(process.env.DB_PORT),
    database: process.env.DB_NAME,

    ssl: {
        ca: caCertificate,
        rejectUnauthorized: true
    },

    waitForConnections: true,
    connectionLimit: 5,
    queueLimit: 0
});

// ========================================
// 4. BẢNG LƯU ẢNH
// ========================================

// Tạo bảng image_blobs nếu chưa tồn tại.
// Không thay đổi cấu trúc bảng products và users.
connection.query(`
    CREATE TABLE IF NOT EXISTS image_blobs (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,

        image_type VARCHAR(20) NOT NULL,

        entity_id BIGINT NOT NULL,

        image_data LONGBLOB NOT NULL,

        mime_type VARCHAR(100) NOT NULL,

        original_name VARCHAR(255) NULL,

        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,

        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            ON UPDATE CURRENT_TIMESTAMP,

        UNIQUE KEY unique_entity_image (image_type, entity_id),

        INDEX idx_entity (image_type, entity_id)

    ) ENGINE=InnoDB
`, (tableErr) => {
    if (tableErr) {
        console.error(
            'KHÔNG TẠO ĐƯỢC BẢNG image_blobs:',
            tableErr.message
        );

        process.exit(1);
    }

    console.log('Bảng image_blobs đã sẵn sàng.');

    startServer();
});

// ========================================
// 5. HÀM LƯU ẢNH VÀO MYSQL
// ========================================

function saveImage(imageType, entityId, file, callback) {

    if (!file) {
        return callback(null);
    }

    const sql = `
        INSERT INTO image_blobs
        (
            image_type,
            entity_id,
            image_data,
            mime_type,
            original_name
        )
        VALUES (?, ?, ?, ?, ?)

        ON DUPLICATE KEY UPDATE
            image_data = VALUES(image_data),
            mime_type = VALUES(mime_type),
            original_name = VALUES(original_name),
            updated_at = CURRENT_TIMESTAMP
    `;

    connection.query(
        sql,
        [
            imageType,
            entityId,
            file.buffer,
            file.mimetype,
            file.originalname
        ],
        callback
    );
}

// ========================================
// 6. HÀM TRẢ ẢNH TỪ MYSQL
// ========================================

function sendImage(imageType, entityId, res) {

    connection.query(
        `
        SELECT image_data, mime_type
        FROM image_blobs
        WHERE image_type = ?
        AND entity_id = ?
        LIMIT 1
        `,
        [imageType, entityId],

        (err, results) => {

            if (err) {
                console.error('LỖI ĐỌC ẢNH MYSQL:', err.message);

                return res.status(500).json({
                    error: 'Không thể tải ảnh'
                });
            }

            if (!results || results.length === 0) {
                return res.status(404).json({
                    error: 'Không tìm thấy ảnh trong Aiven MySQL'
                });
            }

            res.setHeader(
                'Content-Type',
                results[0].mime_type || 'application/octet-stream'
            );

            res.setHeader('Cache-Control', 'no-store');

            res.send(results[0].image_data);
        }
    );
}

// ========================================
// 7. API TRUY XUẤT ẢNH
// ========================================

// Ảnh sản phẩm.
app.get('/api/images/products/:id', (req, res) => {
    sendImage('product', req.params.id, res);
});

// Ảnh đại diện.
app.get('/api/images/avatars/:id', (req, res) => {
    sendImage('avatar', req.params.id, res);
});

// ========================================
// 8. KIỂM TRA KẾT NỐI AIVEN
// ========================================

connection.getConnection((err, dbConnection) => {

    if (err) {
        console.error('================================');
        console.error('LỖI KẾT NỐI AIVEN MYSQL');
        console.error(err.message);

        console.error(
            'Kiểm tra DB_HOST, DB_USER, DB_PASSWORD, DB_PORT, DB_NAME và DB_SSL_CA.'
        );

        console.error('================================');

        process.exit(1);
    }

    console.log('================================');
    console.log('KẾT NỐI AIVEN MYSQL THÀNH CÔNG!');
    console.log('Nam Nguyen Pharma đã sẵn sàng.');
    console.log('================================');

    dbConnection.release();
});

// ========================================
// 9. API XÁC THỰC BẢO MẬT
// Dành cho edit-profile.html
// ========================================

app.post('/api/verify-for-edit', (req, res) => {

    const {
        username,
        password,
        security_answer
    } = req.body;

    if (!username || !password || !security_answer) {
        return res.status(400).json({
            error: 'Vui lòng nhập đầy đủ thông tin xác thực'
        });
    }

    const sql = `
        SELECT *
        FROM users
        WHERE username = ?
        AND password = ?
        AND security_answer = ?
    `;

    connection.query(
        sql,
        [
            username.trim(),
            password.trim(),
            security_answer.trim()
        ],

        (err, results) => {

            if (err) {
                console.error('LỖI SQL VERIFY:', err.message);

                return res.status(500).json({
                    error: 'Lỗi hệ thống khi xác thực'
                });
            }

            if (results.length > 0) {
                return res.json({
                    success: true,
                    message: 'Xác thực thành công',
                    user: results[0]
                });
            }

            return res.status(401).json({
                success: false,
                error: 'Tài khoản hoặc thông tin bảo mật không chính xác!'
            });
        }
    );
});

// ========================================
// 10. API SẢN PHẨM
// ========================================

// Lấy tất cả sản phẩm.
app.get('/api/products', (req, res) => {

    connection.query(
        'SELECT * FROM products',

        (err, results) => {

            if (err) {
                console.error('LỖI LẤY SẢN PHẨM:', err.message);

                return res.status(500).json({
                    error: err.message
                });
            }

            res.json(results);
        }
    );
});

// Tìm kiếm sản phẩm.
app.get('/api/products/search', (req, res) => {

    const query = req.query.q || '';

    const sql = `
        SELECT *
        FROM products
        WHERE name LIKE ?
    `;

    connection.query(
        sql,
        [`%${query}%`],

        (err, results) => {

            if (err) {
                return res.status(500).json({
                    error: err.message
                });
            }

            res.json(results);
        }
    );
});

// Lấy sản phẩm theo ID.
app.get('/api/products/:id', (req, res) => {

    const productId = req.params.id;

    connection.query(
        'SELECT * FROM products WHERE id = ?',
        [productId],

        (err, results) => {

            if (err) {
                return res.status(500).json({
                    error: 'Lỗi server'
                });
            }

            if (results.length === 0) {
                return res.status(404).json({
                    error: 'Không tìm thấy sản phẩm'
                });
            }

            res.json(results[0]);
        }
    );
});

// ========================================
// THÊM SẢN PHẨM
// ========================================

app.post(
    '/api/products',
    upload.single('image_urls'),
    (req, res) => {

        const {
            name,
            price,
            description
        } = req.body;

        if (!name || !price) {
            return res.status(400).json({
                error: 'Thiếu tên hoặc giá sản phẩm'
            });
        }

        const sql = `
            INSERT INTO products
            (
                name,
                price,
                description,
                image_urls
            )
            VALUES (?, ?, ?, ?)
        `;

        connection.query(
            sql,
            [
                name,
                price,
                description,
                ''
            ],

            (err, result) => {

                if (err) {
                    console.error(
                        'LỖI SQL THÊM THUỐC:',
                        err.message
                    );

                    return res.status(500).json({
                        error: 'Lỗi database khi thêm thuốc'
                    });
                }

                const productId = result.insertId;

                const imageUrl = req.file
                    ? `/api/images/products/${productId}`
                    : '';

                saveImage(
                    'product',
                    productId,
                    req.file,

                    (imageErr) => {

                        if (imageErr) {
                            console.error(
                                'LỖI LƯU ẢNH THUỐC:',
                                imageErr.message
                            );

                            return res.status(500).json({
                                error: 'Đã tạo sản phẩm nhưng không lưu được ảnh'
                            });
                        }

                        connection.query(
                            'UPDATE products SET image_urls = ? WHERE id = ?',
                            [imageUrl, productId],

                            (updateErr) => {

                                if (updateErr) {
                                    console.error(
                                        'LỖI CẬP NHẬT ĐƯỜNG DẪN ẢNH:',
                                        updateErr.message
                                    );

                                    return res.status(500).json({
                                        error: 'Đã lưu ảnh nhưng không cập nhật được sản phẩm'
                                    });
                                }

                                res.json({
                                    success: true,
                                    message: 'Thêm thuốc thành công!',
                                    id: productId,
                                    image_urls: imageUrl
                                });
                            }
                        );
                    }
                );
            }
        );
    }
);

// ========================================
// CẬP NHẬT SẢN PHẨM
// ========================================

app.put(
    '/api/products/:id',
    upload.single('image_urls'),
    (req, res) => {

        const productId = req.params.id;

        const {
            name,
            price,
            description
        } = req.body;

        const updateFields = [
            'name = ?',
            'price = ?',
            'description = ?'
        ];

        const params = [
            name,
            price,
            description
        ];

        if (req.file) {

            const imageUrl = `/api/images/products/${productId}`;

            updateFields.push('image_urls = ?');

            params.push(imageUrl);
        }

        params.push(productId);

        const sql = `
            UPDATE products
            SET ${updateFields.join(', ')}
            WHERE id = ?
        `;

        const performUpdate = () => {

            connection.query(
                sql,
                params,

                (err) => {

                    if (err) {
                        console.error(
                            'LỖI SQL CẬP NHẬT:',
                            err.message
                        );

                        return res.status(500).json({
                            error: 'Lỗi database khi cập nhật thuốc'
                        });
                    }

                    res.json({
                        success: true,
                        message: 'Cập nhật thuốc thành công!',
                        image_urls: req.file
                            ? `/api/images/products/${productId}`
                            : undefined
                    });
                }
            );
        };

        if (req.file) {

            saveImage(
                'product',
                productId,
                req.file,

                (imageErr) => {

                    if (imageErr) {
                        console.error(
                            'LỖI LƯU ẢNH THUỐC:',
                            imageErr.message
                        );

                        return res.status(500).json({
                            error: 'Không thể lưu ảnh thuốc vào MySQL'
                        });
                    }

                    performUpdate();
                }
            );

        } else {

            performUpdate();
        }
    }
);

// ========================================
// XÓA SẢN PHẨM
// ========================================

app.delete('/api/products/:id', (req, res) => {

    const productId = req.params.id;

    connection.query(
        'DELETE FROM products WHERE id = ?',
        [productId],

        (err) => {

            if (err) {
                console.error('LỖI SQL XÓA:', err.message);

                return res.status(500).json({
                    error: 'Không thể xóa thuốc'
                });
            }

            // Xóa ảnh tương ứng trong bảng image_blobs.
            connection.query(
                `
                DELETE FROM image_blobs
                WHERE image_type = 'product'
                AND entity_id = ?
                `,
                [productId],

                (imageErr) => {

                    if (imageErr) {
                        console.error(
                            'LỖI XÓA ẢNH SẢN PHẨM:',
                            imageErr.message
                        );
                    }

                    res.json({
                        success: true,
                        message: 'Đã xóa thuốc khỏi kho!'
                    });
                }
            );
        }
    );
});

// ========================================
// 11. API ĐẶT HÀNG
// ========================================

// Tạo đơn hàng.
app.post('/api/orders', (req, res) => {

    const {
        userId,
        productId,
        quantity,
        address,
        note,
        totalPrice
    } = req.body;

    if (!userId || !productId || !quantity) {
        return res.status(400).json({
            error: 'Thiếu thông tin đơn hàng cần thiết'
        });
    }

    const sql = `
        INSERT INTO orders
        (
            user_id,
            product_id,
            quantity,
            address,
            note,
            total_price,
            order_date
        )
        VALUES (?, ?, ?, ?, ?, ?, NOW())
    `;

    const values = [
        userId,
        productId,
        quantity,
        address,
        note,
        totalPrice
    ];

    connection.query(
        sql,
        values,

        (err, result) => {

            if (err) {
                console.error('LỖI SQL ORDERS:', err.message);

                return res.status(500).json({
                    error: 'Lỗi lưu đơn hàng',
                    detail: err.message
                });
            }

            res.json({
                success: true,
                message: 'Đặt hàng thành công!',
                orderId: result.insertId
            });
        }
    );
});

// Lấy lịch sử đơn hàng.
app.get('/api/orders/:userId', (req, res) => {

    const userId = req.params.userId;

    const sql = `
        SELECT
            o.id,
            o.quantity,
            o.total_price,
            o.address,
            o.order_date,
            o.note,
            p.name AS product_name,
            p.image_urls
        FROM orders o
        JOIN products p ON o.product_id = p.id
        WHERE o.user_id = ?
        ORDER BY o.order_date DESC
    `;

    connection.query(
        sql,
        [userId],

        (err, results) => {

            if (err) {
                console.error(
                    'LỖI LẤY LỊCH SỬ ĐƠN HÀNG:',
                    err.message
                );

                return res.status(500).json({
                    error: 'Lỗi hệ thống'
                });
            }

            res.json(results);
        }
    );
});

// ========================================
// 12. API ĐÁNH GIÁ
// ========================================

// Thêm đánh giá.
app.post('/api/reviews', (req, res) => {

    const {
        productId,
        userId,
        content
    } = req.body;

    if (!content || content.trim() === '') {
        return res.status(400).json({
            error: 'Nội dung đánh giá không được để trống'
        });
    }

    const sql = `
        INSERT INTO reviews
        (product_id, user_id, content)
        VALUES (?, ?, ?)
    `;

    connection.query(
        sql,
        [productId, userId, content],

        (err) => {

            if (err) {
                console.error('LỖI SQL REVIEWS:', err.message);

                return res.status(500).json({
                    error: 'Lỗi lưu đánh giá',
                    detail: err.message
                });
            }

            res.json({
                success: true,
                message: 'Đánh giá thành công!'
            });
        }
    );
});

// Lấy đánh giá của sản phẩm.
app.get('/api/reviews/:productId', (req, res) => {

    const sql = `
        SELECT
            r.content,
            r.created_at,
            u.fullname,
            u.avatar_url
        FROM reviews r
        JOIN users u ON r.user_id = u.id
        WHERE r.product_id = ?
        ORDER BY r.created_at DESC
    `;

    connection.query(
        sql,
        [req.params.productId],

        (err, results) => {

            if (err) {
                console.error('LỖI LẤY ĐÁNH GIÁ:', err.message);

                return res.status(500).json({
                    error: 'Lỗi tải đánh giá'
                });
            }

            res.json(results);
        }
    );
});

// ========================================
// 13. API ĐĂNG KÝ TÀI KHOẢN
// ========================================

app.post(
    '/api/register',
    upload.single('avatar'),
    (req, res) => {

        const {
            username,
            password,
            fullname,
            email,
            phone,
            address,
            security_question,
            security_answer
        } = req.body;

        if (!username || !password || !fullname) {
            return res.status(400).json({
                error: 'Vui lòng điền các trường bắt buộc (User, Pass, Họ tên)'
            });
        }

        const sql = `
            INSERT INTO users
            (
                username,
                password,
                fullname,
                email,
                phone,
                address,
                avatar_url,
                security_question,
                security_answer
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `;

        connection.query(
            sql,
            [
                username,
                password,
                fullname,
                email,
                phone,
                address,
                '',
                security_question,
                security_answer
            ],

            (err, result) => {

                if (err) {
                    console.error('LỖI SQL ĐĂNG KÝ:', err.message);

                    if (err.code === 'ER_DUP_ENTRY') {
                        return res.status(400).json({
                            error: 'Tên đăng nhập hoặc Email đã tồn tại!'
                        });
                    }

                    return res.status(500).json({
                        error: 'Lỗi đăng ký tài khoản'
                    });
                }

                const userId = result.insertId;

                const avatarUrl = req.file
                    ? `/api/images/avatars/${userId}`
                    : '/uploads/default-avatar.png';

                saveImage(
                    'avatar',
                    userId,
                    req.file,

                    (imageErr) => {

                        if (imageErr) {
                            console.error(
                                'LỖI LƯU AVATAR:',
                                imageErr.message
                            );

                            return res.status(500).json({
                                error: 'Đã tạo tài khoản nhưng không lưu được avatar'
                            });
                        }

                        connection.query(
                            'UPDATE users SET avatar_url = ? WHERE id = ?',
                            [avatarUrl, userId],

                            (updateErr) => {

                                if (updateErr) {
                                    console.error(
                                        'LỖI CẬP NHẬT AVATAR:',
                                        updateErr.message
                                    );

                                    return res.status(500).json({
                                        error: 'Đã tạo tài khoản nhưng không cập nhật được avatar'
                                    });
                                }

                                res.json({
                                    success: true,
                                    message: 'Đăng ký thành công!',
                                    userId,
                                    avatar_url: avatarUrl
                                });
                            }
                        );
                    }
                );
            }
        );
    }
);

// ========================================
// 14. API ĐĂNG NHẬP
// ========================================

app.post('/api/login', (req, res) => {

    const {
        username,
        password
    } = req.body;

    if (!username || !password) {
        return res.status(400).json({
            error: 'Vui lòng nhập đủ user/pass'
        });
    }

    const sql = `
        SELECT *
        FROM users
        WHERE username = ?
        AND password = ?
    `;

    connection.query(
        sql,
        [
            username.trim(),
            password.trim()
        ],

        (err, results) => {

            if (err) {
                console.error('LỖI ĐĂNG NHẬP:', err.message);

                return res.status(500).json({
                    error: 'Lỗi hệ thống'
                });
            }

            if (results.length > 0) {
                return res.json({
                    user: results[0]
                });
            }

            return res.status(401).json({
                error: 'Sai tài khoản hoặc mật khẩu!'
            });
        }
    );
});

// ========================================
// 15. API CẬP NHẬT HỒ SƠ
// ========================================

app.put(
    '/api/users/:id',
    upload.single('avatar'),
    (req, res) => {

        const userId = req.params.id;

        const {
            fullname,
            email,
            phone,
            password,
            security_question,
            security_answer
        } = req.body;

        const updateFields = [];
        const params = [];

        if (fullname) {
            updateFields.push('fullname = ?');
            params.push(fullname);
        }

        if (email) {
            updateFields.push('email = ?');
            params.push(email);
        }

        if (phone) {
            updateFields.push('phone = ?');
            params.push(phone);
        }

        if (password) {
            updateFields.push('password = ?');
            params.push(password);
        }

        if (security_question) {
            updateFields.push('security_question = ?');
            params.push(security_question);
        }

        if (security_answer) {
            updateFields.push('security_answer = ?');
            params.push(security_answer);
        }

        if (req.file) {
            updateFields.push('avatar_url = ?');

            params.push(`/api/images/avatars/${userId}`);
        }

        if (updateFields.length === 0) {
            return res.status(400).json({
                error: 'Không có thông tin nào được thay đổi'
            });
        }

        params.push(userId);

        const sql = `
            UPDATE users
            SET ${updateFields.join(', ')}
            WHERE id = ?
        `;

        const performUpdate = () => {

            connection.query(
                sql,
                params,

                (err) => {

                    if (err) {
                        console.error(
                            'LỖI CẬP NHẬT USER:',
                            err.message
                        );

                        return res.status(500).json({
                            error: 'Cập nhật thất bại'
                        });
                    }

                    connection.query(
                        'SELECT * FROM users WHERE id = ?',
                        [userId],

                        (selectErr, results) => {

                            if (selectErr) {
                                return res.status(500).json({
                                    error: 'Cập nhật thành công nhưng không thể tải lại hồ sơ'
                                });
                            }

                            if (results.length === 0) {
                                return res.status(404).json({
                                    error: 'Không tìm thấy tài khoản'
                                });
                            }

                            res.json({
                                message: 'Cập nhật thành công',
                                user: results[0]
                            });
                        }
                    );
                }
            );
        };

        if (req.file) {

            saveImage(
                'avatar',
                userId,
                req.file,

                (imageErr) => {

                    if (imageErr) {
                        console.error(
                            'LỖI LƯU AVATAR:',
                            imageErr.message
                        );

                        return res.status(500).json({
                            error: 'Không thể lưu avatar vào MySQL'
                        });
                    }

                    performUpdate();
                }
            );

        } else {

            performUpdate();
        }
    }
);

// ========================================
// 16. API XÓA TÀI KHOẢN
// ========================================

app.delete('/api/users/:id', (req, res) => {

    const userId = req.params.id;

    const {
        password,
        security_answer
    } = req.body;

    if (!password || !security_answer) {
        return res.status(400).json({
            error: 'Thiếu thông tin xác thực để xóa tài khoản'
        });
    }

    const checkSql = `
        SELECT *
        FROM users
        WHERE id = ?
        AND password = ?
        AND security_answer = ?
    `;

    connection.query(
        checkSql,
        [
            userId,
            password.trim(),
            security_answer.trim()
        ],

        (err, results) => {

            if (err) {
                console.error(
                    'LỖI KIỂM TRA TÀI KHOẢN:',
                    err.message
                );

                return res.status(500).json({
                    error: 'Lỗi kiểm tra dữ liệu'
                });
            }

            if (results.length === 0) {
                return res.status(401).json({
                    error: 'Mật khẩu hoặc câu trả lời bí mật không chính xác!'
                });
            }

            const deleteSql = `
                DELETE FROM users
                WHERE id = ?
            `;

            connection.query(
                deleteSql,
                [userId],

                (deleteErr) => {

                    if (deleteErr) {
                        console.error(
                            'LỖI XÓA TÀI KHOẢN:',
                            deleteErr.message
                        );

                        return res.status(500).json({
                            error: 'Không thể xóa tài khoản lúc này'
                        });
                    }

                    // Xóa avatar tương ứng.
                    connection.query(
                        `
                        DELETE FROM image_blobs
                        WHERE image_type = 'avatar'
                        AND entity_id = ?
                        `,
                        [userId],

                        (imageErr) => {

                            if (imageErr) {
                                console.error(
                                    'LỖI XÓA AVATAR:',
                                    imageErr.message
                                );
                            }

                            res.json({
                                success: true,
                                message: 'Tài khoản đã được xóa vĩnh viễn'
                            });
                        }
                    );
                }
            );
        }
    );
});

// ========================================
// 17. XỬ LÝ LỖI UPLOAD
// ========================================

app.use((err, req, res, next) => {

    if (err instanceof multer.MulterError) {

        if (err.code === 'LIMIT_FILE_SIZE') {
            return res.status(400).json({
                error: 'Ảnh tải lên không được vượt quá 5 MB'
            });
        }

        return res.status(400).json({
            error: err.message
        });
    }

    if (err) {
        console.error('LỖI SERVER:', err.message);

        return res.status(400).json({
            error: err.message || 'Đã xảy ra lỗi'
        });
    }

    next();
});

// ========================================
// 18. KIỂM TRA SERVER
// ========================================

app.get('/api/health', (req, res) => {

    res.json({
        success: true,
        message: 'Nam Nguyen Pharma API đang hoạt động',
        database: 'Aiven MySQL',
        imageStorage: 'Aiven MySQL LONGBLOB'
    });
});

// ========================================
// 19. KHỞI ĐỘNG SERVER
// ========================================

const PORT = process.env.PORT || 3000;

function startServer() {

    app.listen(PORT, '0.0.0.0', () => {

        console.log('================================');
        console.log(`Nam Nguyen Pharma API đang chạy tại port ${PORT}`);
        console.log('Lưu trữ ảnh: Aiven MySQL');
        console.log('================================');
    });
}