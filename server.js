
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
        // Cho phép request không có Origin (ví dụ công cụ kiểm tra API).
        if (!origin) {
            return callback(null, true);
        }

        // Cho phép các domain đã khai báo.
        if (allowedOrigins.includes(origin)) {
            return callback(null, true);
        }

        // Cho phép domain Netlify dạng mặc định.
        if (/^https:\/\/[a-z0-9-]+\.netlify\.app$/i.test(origin)) {
            return callback(null, true);
        }

        return callback(new Error('Domain không được phép truy cập API'));
    }
}));

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ========================================
// 2. CẤU HÌNH LƯU TRỮ ẢNH
// ========================================

// Render:
// UPLOAD_DIR=/var/data/uploads
//
// Chạy local:
// Mặc định public/uploads

const uploadDir = process.env.UPLOAD_DIR
    ? path.resolve(process.env.UPLOAD_DIR)
    : path.join(__dirname, 'public', 'uploads');

if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
}

console.log('Thư mục lưu ảnh:', uploadDir);

// Cấu hình lưu file bằng Multer.
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, uploadDir);
    },

    filename: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();

        const uniqueName =
            Date.now() + '-' +
            Math.round(Math.random() * 1e9) +
            ext;

        cb(null, uniqueName);
    }
});

// Chỉ nhận hình ảnh, tối đa 5 MB.
const upload = multer({
    storage: storage,

    limits: {
        fileSize: 5 * 1024 * 1024
    },

    fileFilter: (req, file, cb) => {
        if (!file.mimetype.startsWith('image/')) {
            return cb(new Error('Chỉ chấp nhận file hình ảnh!'));
        }

        cb(null, true);
    }
});

// Phục vụ ảnh đã tải lên.
app.use('/uploads', express.static(uploadDir));

// Giữ khả năng phục vụ các file tĩnh trong public.
app.use(express.static(path.join(__dirname, 'public')));

// ========================================
// 3. KẾT NỐI DATABASE AIVEN MYSQL
// ========================================

// Kiểm tra các biến môi trường bắt buộc.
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

// Kiểm tra kết nối Aiven.
connection.getConnection((err, dbConnection) => {
    if (err) {
        console.error('================================');
        console.error('LỖI KẾT NỐI AIVEN MYSQL');
        console.error(err.message);
        console.error('Kiểm tra DB_HOST, DB_USER, DB_PASSWORD, DB_PORT, DB_NAME và DB_SSL_CA.');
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
// 4. API XÁC THỰC BẢO MẬT
// Dành cho edit-profile.html
// ========================================

app.post('/api/verify-for-edit', (req, res) => {
    const { username, password, security_answer } = req.body;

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
// 5. API SẢN PHẨM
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

    const sql = 'SELECT * FROM products WHERE name LIKE ?';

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

// Thêm sản phẩm.
app.post('/api/products', upload.single('image_urls'), (req, res) => {
    const { name, price, description } = req.body;

    const imageUrl = req.file
        ? `/uploads/${req.file.filename}`
        : '';

    if (!name || !price) {
        return res.status(400).json({
            error: 'Thiếu tên hoặc giá sản phẩm'
        });
    }

    const sql = `
        INSERT INTO products
        (name, price, description, image_urls)
        VALUES (?, ?, ?, ?)
    `;

    connection.query(
        sql,
        [name, price, description, imageUrl],
        (err, result) => {
            if (err) {
                console.error('LỖI SQL THÊM THUỐC:', err.message);

                return res.status(500).json({
                    error: 'Lỗi database khi thêm thuốc'
                });
            }

            res.json({
                success: true,
                message: 'Thêm thuốc thành công!',
                id: result.insertId
            });
        }
    );
});

// Cập nhật sản phẩm.
app.put('/api/products/:id', upload.single('image_urls'), (req, res) => {
    const productId = req.params.id;

    const { name, price, description } = req.body;

    const imageUrl = req.file
        ? `/uploads/${req.file.filename}`
        : null;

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

    if (imageUrl) {
        updateFields.push('image_urls = ?');
        params.push(imageUrl);
    }

    params.push(productId);

    const sql = `
        UPDATE products
        SET ${updateFields.join(', ')}
        WHERE id = ?
    `;

    connection.query(
        sql,
        params,
        (err, result) => {
            if (err) {
                console.error('LỖI SQL CẬP NHẬT:', err.message);

                return res.status(500).json({
                    error: 'Lỗi database khi cập nhật thuốc'
                });
            }

            res.json({
                success: true,
                message: 'Cập nhật thuốc thành công!'
            });
        }
    );
});

// Xóa sản phẩm.
app.delete('/api/products/:id', (req, res) => {
    const productId = req.params.id;

    const sql = 'DELETE FROM products WHERE id = ?';

    connection.query(
        sql,
        [productId],
        (err, result) => {
            if (err) {
                console.error('LỖI SQL XÓA:', err.message);

                return res.status(500).json({
                    error: 'Không thể xóa sản phẩm'
                });
            }

            res.json({
                success: true,
                message: 'Đã xóa thuốc khỏi kho!'
            });
        }
    );
});

// ========================================
// 6. API ĐẶT HÀNG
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

// Lấy lịch sử đơn hàng của người dùng.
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
                console.error('LỖI LẤY LỊCH SỬ ĐƠN HÀNG:', err.message);

                return res.status(500).json({
                    error: 'Lỗi hệ thống'
                });
            }

            res.json(results);
        }
    );
});

// ========================================
// 7. API ĐÁNH GIÁ
// ========================================

// Thêm đánh giá.
app.post('/api/reviews', (req, res) => {
    const { productId, userId, content } = req.body;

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
        (err, result) => {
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
// 8. API ĐĂNG KÝ TÀI KHOẢN
// ========================================

app.post('/api/register', upload.single('avatar'), (req, res) => {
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

    const avatarUrl = req.file
        ? `/uploads/${req.file.filename}`
        : '/uploads/default-avatar.png';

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

    const values = [
        username,
        password,
        fullname,
        email,
        phone,
        address,
        avatarUrl,
        security_question,
        security_answer
    ];

    connection.query(
        sql,
        values,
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

            res.json({
                success: true,
                message: 'Đăng ký thành công!',
                userId: result.insertId
            });
        }
    );
});

// ========================================
// 9. API ĐĂNG NHẬP
// ========================================

app.post('/api/login', (req, res) => {
    const { username, password } = req.body;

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
        [username.trim(), password.trim()],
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
// 10. API CẬP NHẬT HỒ SƠ
// ========================================

app.put('/api/users/:id', upload.single('avatar'), (req, res) => {
    const userId = req.params.id;

    const {
        fullname,
        email,
        phone,
        password,
        security_question,
        security_answer
    } = req.body;

    const avatarUrl = req.file
        ? `/uploads/${req.file.filename}`
        : null;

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

    if (avatarUrl) {
        updateFields.push('avatar_url = ?');
        params.push(avatarUrl);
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

    connection.query(
        sql,
        params,
        (err, result) => {
            if (err) {
                console.error('LỖI CẬP NHẬT USER:', err.message);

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
});

// ========================================
// 11. API XÓA TÀI KHOẢN
// Dành cho trang profile
// ========================================

app.delete('/api/users/:id', (req, res) => {
    const userId = req.params.id;

    const { password, security_answer } = req.body;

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
                console.error('LỖI KIỂM TRA TÀI KHOẢN:', err.message);

                return res.status(500).json({
                    error: 'Lỗi kiểm tra dữ liệu'
                });
            }

            if (results.length === 0) {
                return res.status(401).json({
                    error: 'Mật khẩu hoặc câu trả lời bí mật không chính xác!'
                });
            }

            const deleteSql = 'DELETE FROM users WHERE id = ?';

            connection.query(
                deleteSql,
                [userId],
                (deleteErr, result) => {
                    if (deleteErr) {
                        console.error('LỖI XÓA TÀI KHOẢN:', deleteErr.message);

                        return res.status(500).json({
                            error: 'Không thể xóa tài khoản lúc này'
                        });
                    }

                    res.json({
                        success: true,
                        message: 'Tài khoản đã được xóa vĩnh viễn'
                    });
                }
            );
        }
    );
});

// ========================================
// 12. XỬ LÝ LỖI UPLOAD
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
// 13. KIỂM TRA SERVER
// ========================================

app.get('/api/health', (req, res) => {
    res.json({
        success: true,
        message: 'Nam Nguyen Pharma API đang hoạt động',
        database: 'Aiven MySQL'
    });
});

// ========================================
// 14. KHỞI ĐỘNG SERVER
// ========================================

const PORT = process.env.PORT || 3000;

app.listen(PORT, '0.0.0.0', () => {
    console.log('================================');
    console.log(`Nam Nguyen Pharma API đang chạy tại port ${PORT}`);
    console.log('================================');
});
