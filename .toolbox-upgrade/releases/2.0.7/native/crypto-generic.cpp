/*	<3 Pinkie Pie

	Thanks to P5yl0 (original C# implementation) & Meishu (pure JS port).

	Original C# source:
	https://github.com/P5yl0/TeraEmulator_2117a/tree/master/Tera_Emulator_Source_2117/GameServer/Crypt
*/

#ifdef __GNUC__
	#define __forceinline __attribute__((always_inline))
#endif

#include <cstdint>
#include <cstring>
#include <node.h>
#include <node_buffer.h>
#include <node_object_wrap.h>

namespace {
	using namespace v8;
	using namespace node;

	__forceinline Local<String> NewString(Isolate* isolate, const char* data) {
		return String::NewFromUtf8(isolate, data, NewStringType::kNormal).ToLocalChecked();
	}

	class TeraCrypto : public ObjectWrap {
		// Single contiguous precomputed table [0..54]=t1, [55..111]=t2, [112..169]=t3.
		// Each entry packs low 32 bits = sum_k and bit 32 = carry b_k (bits 33..63 = 0).
		// Keeping one base pointer saves 2 GPRs so all hot state stays register-resident.
		uint64_t tbl[170];
		uint64_t cur1 = 0, cur2 = 0, cur3 = 0;
		uint32_t i1 = 0, i2 = 0, i3 = 0;
		uint32_t sum = 0;
		int pos = 0;

		explicit TeraCrypto(const unsigned int* data) {
			const uint32_t* d1 = reinterpret_cast<const uint32_t*>(data);
			const uint32_t* d2 = d1 + 55;
			const uint32_t* d3 = d1 + 112;
			for (int i = 0; i < 55; i++) {
				int j = i + 31;
				if (j >= 55) j -= 55;
				tbl[i] = static_cast<uint64_t>(d1[i]) + static_cast<uint64_t>(d1[j]);
			}
			for (int i = 0; i < 57; i++) {
				int j = i + 50;
				if (j >= 57) j -= 57;
				tbl[55 + i] = static_cast<uint64_t>(d2[i]) + static_cast<uint64_t>(d2[j]);
			}
			for (int i = 0; i < 58; i++) {
				int j = i + 39;
				if (j >= 58) j -= 58;
				tbl[112 + i] = static_cast<uint64_t>(d3[i]) + static_cast<uint64_t>(d3[j]);
			}
		}

		__forceinline static uint32_t step(
			const uint64_t* __restrict t,
			uint64_t& lcur1, uint64_t& lcur2, uint64_t& lcur3,
			uint32_t& li1, uint32_t& li2, uint32_t& li3) {
			const uint64_t v1 = t[li1];
			const uint64_t v2 = t[55u + li2];
			const uint64_t v3 = t[112u + li3];

			const uint64_t maj = ((lcur1 & lcur2) | (lcur3 & (lcur1 | lcur2))) & (1ULL << 32);

			const uint32_t neq1 = static_cast<uint32_t>((lcur1 ^ maj) >> 32);
			const uint32_t neq2 = static_cast<uint32_t>((lcur2 ^ maj) >> 32);
			const uint32_t neq3 = static_cast<uint32_t>((lcur3 ^ maj) >> 32);

			const uint32_t ni1 = li1 + (neq1 ^ 1u);
			const uint32_t ni2 = li2 + (neq2 ^ 1u);
			const uint32_t ni3 = li3 + (neq3 ^ 1u);
			li1 = (ni1 == 55u) ? 0u : ni1;
			li2 = (ni2 == 57u) ? 0u : ni2;
			li3 = (ni3 == 58u) ? 0u : ni3;

			const uint64_t m1 = static_cast<uint64_t>(neq1) - 1ULL;
			const uint64_t m2 = static_cast<uint64_t>(neq2) - 1ULL;
			const uint64_t m3 = static_cast<uint64_t>(neq3) - 1ULL;

			lcur1 ^= (lcur1 ^ v1) & m1;
			lcur2 ^= (lcur2 ^ v2) & m2;
			lcur3 ^= (lcur3 ^ v3) & m3;

			return static_cast<uint32_t>(lcur1 ^ lcur2 ^ lcur3);
		}

		void apply(char* __restrict data, size_t length) {
			int lpos = pos;
			uint32_t lsum = sum;

			if (lpos) {
				size_t off = static_cast<size_t>(4 - lpos);
				const char* sumBytes = reinterpret_cast<const char*>(&lsum);
				if (length < off) {
					for (size_t k = 0; k < length; k++) {
						data[k] ^= sumBytes[lpos + k];
					}
					pos = (lpos + static_cast<int>(length)) & 3;
					return;
				}
				switch (off) {
					case 1:
						data[0] ^= sumBytes[lpos];
						data += 1;
						break;
					case 2:
						data[0] ^= sumBytes[lpos];
						data[1] ^= sumBytes[lpos + 1];
						data += 2;
						break;
					case 3:
						data[0] ^= sumBytes[lpos];
						data[1] ^= sumBytes[lpos + 1];
						data[2] ^= sumBytes[lpos + 2];
						data += 3;
						break;
				}
				lpos = 0;
				length -= off;
				if (length == 0) {
					pos = 0;
					return;
				}
			}

			const uint64_t* __restrict t = tbl;
			uint64_t lcur1 = cur1, lcur2 = cur2, lcur3 = cur3;
			uint32_t li1 = i1, li2 = i2, li3 = i3;

			size_t len8 = length >> 3;
			while (len8--) {
				const uint32_t s0 = step(t, lcur1, lcur2, lcur3, li1, li2, li3);
				const uint32_t s1 = step(t, lcur1, lcur2, lcur3, li1, li2, li3);
				const uint64_t ks = static_cast<uint64_t>(s0) | (static_cast<uint64_t>(s1) << 32);
				uint64_t word;
				std::memcpy(&word, data, 8);
				word ^= ks;
				std::memcpy(data, &word, 8);
				data += 8;
				lsum = s1;
			}

			if (length & 4) {
				lsum = step(t, lcur1, lcur2, lcur3, li1, li2, li3);
				uint32_t word;
				std::memcpy(&word, data, 4);
				word ^= lsum;
				std::memcpy(data, &word, 4);
				data += 4;
			}

			const size_t rem = length & 3;
			if (rem) {
				lsum = step(t, lcur1, lcur2, lcur3, li1, li2, li3);
				const char* sumBytes = reinterpret_cast<const char*>(&lsum);
				switch (rem) {
					case 1:
						data[0] ^= sumBytes[0];
						lpos = 1;
						break;
					case 2:
						data[0] ^= sumBytes[0];
						data[1] ^= sumBytes[1];
						lpos = 2;
						break;
					case 3:
						data[0] ^= sumBytes[0];
						data[1] ^= sumBytes[1];
						data[2] ^= sumBytes[2];
						lpos = 3;
						break;
				}
			}

			cur1 = lcur1; cur2 = lcur2; cur3 = lcur3;
			i1 = li1; i2 = li2; i3 = li3;
			sum = lsum;
			pos = lpos;
		}

		static void Apply(const FunctionCallbackInfo<Value>& args) {
			if (args.Length() < 1) return;

			Local<Value> arg0 = args[0];
			if (!arg0->IsArrayBufferView()) return;

			Local<ArrayBufferView> view = arg0.As<ArrayBufferView>();
			const size_t len = view->ByteLength();
			if (len == 0) return;

			TeraCrypto* obj = ObjectWrap::Unwrap<TeraCrypto>(args.This());
			obj->apply(Buffer::Data(arg0), len);
		}

		static void New(const FunctionCallbackInfo<Value>& args) {
			Isolate* isolate = args.GetIsolate();

			if (!args.IsConstructCall()) {
				isolate->ThrowException(Exception::TypeError(NewString(isolate, "Constructor cannot be be invoked without \"new\"")));
				return;
			}
			if (args.Length() < 1) {
				isolate->ThrowException(Exception::TypeError(NewString(isolate, "key is required")));
				return;
			}

			Local<Value> arg0 = args[0];
			if (!arg0->IsArrayBufferView()) {
				isolate->ThrowException(Exception::TypeError(NewString(isolate, "key must be a buffer")));
				return;
			}
			if (Buffer::Length(arg0) != 680) {
				isolate->ThrowException(Exception::TypeError(NewString(isolate, "key must be 680 bytes long")));
				return;
			}

			TeraCrypto* obj = new TeraCrypto(reinterpret_cast<const unsigned int*>(Buffer::Data(arg0)));
			obj->Wrap(args.This());
			args.GetReturnValue().Set(args.This());
		}

	public:
		static void Init(Local<Object> module) {
			Isolate* isolate = Isolate::GetCurrent();
			Local<Context> context = isolate->GetCurrentContext();

			Local<FunctionTemplate> tpl = FunctionTemplate::New(isolate, New);
			tpl->SetClassName(NewString(isolate, "TeraCrypto"));
			tpl->InstanceTemplate()->SetInternalFieldCount(1);

			NODE_SET_PROTOTYPE_METHOD(tpl, "apply", Apply);

			module->Set(context, NewString(isolate, "exports"), tpl->GetFunction(context).ToLocalChecked());
		}
	};

	void Init(Local<Object> exports, Local<Object> module) {
		TeraCrypto::Init(module);
	}

	NODE_MODULE(NODE_GYP_MODULE_NAME, Init)
}
