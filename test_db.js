const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const { DynamoDBDocumentClient, QueryCommand } = require("@aws-sdk/lib-dynamodb");
const zlib = require("zlib");

const client = new DynamoDBClient({ region: "ap-south-1" }); // Guessing region or reading from env? Let's check package.json or utils
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = "Yogi_Studio_DB"; // Let's guess, or we can check the env.
