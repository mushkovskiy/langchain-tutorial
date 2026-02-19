import dotenv from 'dotenv';
import axios from 'axios';
import crypto from 'crypto';
import https from 'https';
dotenv.config();
const { AUTH_URL, GIGACHAT_API_KEY } = process.env;

axios.defaults.httpsAgent = new https.Agent({
    rejectUnauthorized: false
});

const payloadPers = { 'scope': 'GIGACHAT_API_PERS' };

const axiosInstance = axios.create({
    maxBodyLength: Infinity,
    headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Accept': 'application/json',
        'RqUID': crypto.randomUUID(), // уникальный UUID записывается в виде строки из 32 шестнадцатеричных символов
        'Authorization': `Basic ${GIGACHAT_API_KEY}`
    },
});

function oAuth() {
    return axiosInstance.post(AUTH_URL, payloadPers)
        .then(({ data }) => data)
        .catch((error) => console.log(error));
}

export default oAuth;

